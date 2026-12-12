import type { Live2DModel } from 'pixi-live2d-display-webgal'
import { toFileUrl } from '../path_utils'
import { editRuntime } from '../utils/runtimeRegistry'

/**
 * 选中模型对应的参数（"初始参数" / "部件参数" 页签）枚举与写回的统一适配层。
 *
 * 不同 Cubism 版本的 API 差异较大：
 *  - Cubism 4（moc3 / model3.json）
 *      coreModel = CubismModel
 *      枚举：coreModel.parameters.{ids,values,minimumValues,maximumValues}
 *           coreModel.parts.{ids,opacities}
 *      写回：coreModel.setParameterValueById(id, v)
 *           coreModel.setPartOpacityById(id, v)
 *  - Cubism 2（moc / model.json）
 *      coreModel = Live2DModelWebGL
 *      参数枚举：getModelContext()._$qo 取 param count；_$pb 取 {id}[] 列表
 *           min/max：ctx.getParamMin(i) / ctx.getParamMax(i)
 *           当前值：coreModel.getParamFloat(id)
 *      参数写回：coreModel.setParamFloat(id, v)
 *      部件枚举：coreModel._$5S._$F2 数组；i（数组下标）就是 part id（用于回写）
 *           显示名必须通过 e._$NL.id 取得——不是 e.id
 *           当前值：coreModel.getPartsOpacity(i)
 *      部件写回：coreModel.setPartsOpacity(id, value)
 *
 * 注意：不要从 internalModel.settings.initParams / initOpacities 拿 ID，
 * 那些只是 moc 里的初始声明值，不是运行时当前值。运行时当前值必须通过
 * coreModel.getParamFloat(id) / getPartsOpacity(id) 读取。
 *
 * 调用方（EditParamsTab / EditPartsTab）通过传入 selectedModelId 即可，
 * 不再关心 coreModel 的版本差异。
 */
export interface ParamEntry {
  id: string
  min: number
  max: number
  value: number
}

export interface PartEntry {
  /** part id（Cubism 2 下是数组下标 i；用于回写 setPartsOpacity） */
  id: string
  /** 显示名 —— Cubism 2 从 e._$NL.id 取，Cubism 4 直接用 ids[i] */
  name: string
  value: number
}

// ─────────────────────────────────────────────────────────────────────────────
// Motion / Expression extraction from model descriptor JSON
// ─────────────────────────────────────────────────────────────────────────────
//
// Real-shape notes (scanned across the project's extres models):
//   model.json   (Cubism 2)   motions:     顶层 { [name]: [{ file }] }
//                                 expressions: 顶层 [{ name, file }]   (部分模型可能没有)
//   model3.json  (Cubism 3+)  FileReferences.Motions:     { [name]: [{ File }] }
//                                 FileReferences.Expressions: [{ Name, File }]   ← 实际位置
// 字段大小写自动容错：File/file, Name/name

export interface MotionEntry {
  name: string
  path: string
}

export interface ExprEntry {
  name: string
  path: string
}

export interface MotionsAndExpressions {
  motions: MotionEntry[]
  expressions: ExprEntry[]
}

/**
 * 从模型描述 json（model.json / model3.json）读取动作与表情条目，保留 json
 * 中的原始路径（不解析 blob URL）。
 *
 * @param jsonAbsPath 模型描述文件的**绝对路径**，由调用方保证。后端会按
 *                    `/abs_files/<encoded abs-path>` 直接吐出文件内容。
 */
export async function readMotionsAndExpressionsFromJson(
  jsonAbsPath: string,
): Promise<MotionsAndExpressions> {
  const empty: MotionsAndExpressions = { motions: [], expressions: [] }
  if (!jsonAbsPath) return empty
  try {
    const url = toFileUrl(jsonAbsPath)
    if (!url) return empty
    const resp = await fetch(url)
    if (!resp.ok) return empty
    const data: any = await resp.json()
    return {
      motions: parseMotions(data),
      expressions: parseExpressions(data),
    }
  } catch {
    return empty
  }
}

// ── 内部分析函数 ────────────────────────────────────────────────────────────

function pickField<T = any>(obj: any, ...keys: string[]): T | undefined {
  for (const k of keys) {
    const v = readPath(obj, k)
    if (v !== undefined && v !== null) return v as T
  }
  return undefined
}

function readPath(obj: any, path: string): any {
  if (!obj || typeof obj !== 'object') return undefined
  let cur: any = obj
  for (const p of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = cur[p]
  }
  return cur
}

export function parseMotions(data: any, includeMissingPaths = false): MotionEntry[] {
  const motionsObj = pickField<Record<string, any[]>>(
    data,
    'FileReferences.Motions',
    'motions',
  )
  if (!motionsObj || typeof motionsObj !== 'object') return []

  const out: MotionEntry[] = []
  for (const [name, list] of Object.entries(motionsObj)) {
    if (!Array.isArray(list) || list.length === 0) continue
    const first = list[0]
    if (!first || typeof first !== 'object') continue
    const file = pickField<string>(first, 'File', 'file')
    if ((typeof file !== 'string' || !file.trim()) && !includeMissingPaths) continue
    out.push({ name, path: typeof file === 'string' ? file.trim() : '' })
  }
  return out
}

function parseExpressions(data: any): ExprEntry[] {
  const arr = pickField<any[]>(
    data,
    'FileReferences.Expressions',
    'expressions',
  )
  if (!Array.isArray(arr)) return []

  const out: ExprEntry[] = []
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const name = pickField<string>(item, 'Name', 'name')
    const file = pickField<string>(item, 'File', 'file')
    if (typeof name !== 'string' || !name) continue
    if (typeof file !== 'string' || !file) continue
    out.push({ name, path: file })
  }
  return out
}

function readEditModelsMap(): Map<string, Live2DModel> {
  return editRuntime.live2dModels
}

/** 按 id 拿 Live2DModel 实例，找不到返回 null。 */
export function getModelById(selectedModelId: string | null): Live2DModel | null {
  if (!selectedModelId) return null
  return readEditModelsMap().get(selectedModelId) ?? null
}

/** 按 id 拿 coreModel（任意版本统一返回 any，找不到返回 null）。 */
export function getCoreById(selectedModelId: string | null): any | null {
  const m = getModelById(selectedModelId)
  if (!m) return null
  return (m as any).internalModel?.coreModel ?? null
}

/** 列出当前模型所有参数（id + 范围 + 当前值）。找不到模型返回空数组。 */
export function listParameters(selectedModelId: string | null): ParamEntry[] {
  const model = getModelById(selectedModelId)
  if (!model) return []
  return readParametersInternal(model)
}

/** 列出当前模型所有部件（id + 不透明度）。找不到模型返回空数组。 */
export function listParts(selectedModelId: string | null): PartEntry[] {
  const model = getModelById(selectedModelId)
  if (!model) return []
  return readPartsInternal(model)
}

/* 物理输出参数查询：结果按模型 id 缓存（物理 rig 编译后恒定）。
   physics 对象未挂载（异步加载中/无物理）时返回 [] 且不写缓存，待就绪后下一轮提取。 */
const physicsOutputCache = new Map<string, string[]>()

/** 清理指定模型（或全部模型）的物理输出参数缓存。 */
export function clearPhysicsOutputCache(modelId?: string): void {
  if (modelId === undefined) physicsOutputCache.clear()
  else physicsOutputCache.delete(modelId)
}

/** 列出被 Live2D 物理系统驱动的参数 id（去重）。模型不存在或物理未就绪返回空数组。 */
export function listPhysicsOutputIds(selectedModelId: string | null): string[] {
  if (!selectedModelId) return []
  const cached = physicsOutputCache.get(selectedModelId)
  if (cached) return cached
  if (!getModelById(selectedModelId)) return []

  const physics: any = (getModelById(selectedModelId) as any)?.internalModel?.physics
  if (!physics) return []

  const ids = readPhysicsOutputIdsInternal(physics)
  // 空结果不缓存：可能是提取路径未命中，下一轮重试（防止失败被永久缓存）
  if (ids.length) physicsOutputCache.set(selectedModelId, ids)
  return ids
}

function readPhysicsOutputIdsInternal(physics: any): string[] {
  const out = new Set<string>()

  // Cubism 4（首选）：编译后的物理 rig，outputs[].destination.id（构造时已写入）
  const outputs = physics._physicsRig?.outputs
  if (Array.isArray(outputs)) {
    for (const output of outputs) {
      const id = output?.destination?.id
      if (typeof id === 'string' && id) out.add(id)
    }
    return [...out]
  }

  // Cubism 4（fallback）：physics3.json 原始数据
  const settings4 = physics._json?.PhysicsSettings
  if (Array.isArray(settings4)) {
    for (const setting of settings4) {
      if (!Array.isArray(setting?.Output)) continue
      for (const output of setting.Output) {
        const id = output?.Destination?.Id
        if (typeof id === 'string' && id) out.add(id)
      }
    }
    return [...out]
  }

  // Cubism 2：physicsHairs[] 的 target 参数数组为混淆字段 _$qP，
  // 每项的参数 id 在基类字段 _$wL（addTargetParam(type, id, ...) 的 id）
  const hairs = physics.physicsHairs
  if (Array.isArray(hairs)) {
    for (const hair of hairs) {
      const targets = hair?._$qP
      if (!Array.isArray(targets)) continue
      for (const t of targets) {
        const id = t?._$wL
        if (typeof id === 'string' && id) out.add(id)
      }
    }
    return [...out]
  }

  return [...out]
}

/** 写入参数。id 不存在或核心未就绪时静默忽略。 */
export function writeParameter(selectedModelId: string | null, id: string, value: number): void {
  const core = getCoreById(selectedModelId)
  if (!core) return
  if (typeof core.setParameterValueById === 'function') {
    core.setParameterValueById(id, value)
    return
  }
  if (typeof core.setParamFloat === 'function') {
    core.setParamFloat(id, value)
  }
}

/** 写入部件不透明度。id 是 part id（Cubism 4 为字符串，Cubism 2 为数组下标 i）。 */
export function writePartOpacity(selectedModelId: string | null, id: string, value: number): void {
  const core = getCoreById(selectedModelId)
  if (!core) return
  if (typeof core.setPartOpacityById === 'function') {
    core.setPartOpacityById(id, value)
    return
  }
  // Cubism 2：getPartsOpacity / setPartsOpacity 接受 string 或 number id
  if (typeof core.setPartsOpacity === 'function') {
    core.setPartsOpacity(id, value)
  }
}

/* 内部实现 */

export interface ModelParameterSnapshot {
  model: Live2DModel
  values: Array<{ id: string; value: number }>
}

/** 读取独立模型实例的当前参数，不依赖全局运行时注册表。 */
export function captureModelParameters(models: Live2DModel[]): ModelParameterSnapshot[] {
  return models.map(model => {
    const core: any = model.internalModel?.coreModel
    const values: Array<{ id: string; value: number }> = []
    if (typeof core?.getParameterCount === 'function' && typeof core.getParameterValueById === 'function') {
      for (let i = 0; i < core.getParameterCount(); i++) {
        const id = core._parameterIds?.[i]
        if (id == null) continue
        const value = core.getParameterValueById(id)
        if (Number.isFinite(value)) values.push({ id: String(id), value })
      }
    } else if (typeof core?.getParamFloat === 'function') {
      const ctx = core.getModelContext?.()
      const params = Array.isArray(ctx?._$pb) ? ctx._$pb : []
      for (const param of params.slice(0, ctx?._$qo ?? 0)) {
        if (!param?.id) continue
        const value = core.getParamFloat(param.id)
        if (Number.isFinite(value)) values.push({ id: String(param.id), value })
      }
    }
    return { model, values }
  })
}

/** 写回参数并同步运行时的参数缓存，避免下一帧载入旧值。 */
export function restoreModelParameters(snapshot: ModelParameterSnapshot): void {
  const core: any = snapshot.model.internalModel?.coreModel
  if (!core) return
  for (const { id, value } of snapshot.values) {
    if (typeof core.setParameterValueById === 'function') core.setParameterValueById(id, value)
    else if (typeof core.setParamFloat === 'function') core.setParamFloat(id, value)
  }
  if (typeof core.saveParameters === 'function') core.saveParameters()
  else if (typeof core.saveParam === 'function') core.saveParam()
}

function readParametersInternal(model: Live2DModel): ParamEntry[] {
  const core: any = (model as any).internalModel?.coreModel
  if (!core) return []

  // Cubism 4：getParameterCount / getParameterId / getParameterValueById
  // 这条是 Cubism 4 的"按 index 枚举"风格；min/max 用 getParameterMinimumValue/MaximumValue(i)
  if (typeof core.getParameterCount === 'function' && typeof core.getParameterValueById === 'function') {
    const pcount = core.getParameterCount()
    if (!Number.isFinite(pcount) || pcount <= 0) return []
    const ids = core._parameterIds
    if (!Array.isArray(ids)) return []
    const out: ParamEntry[] = []
    for (let i = 0; i < pcount; i++) {
      const id = ids[i]
      if (!id) continue
      out.push({
        id: String(id),
        min: typeof core.getParameterMinimumValue === 'function' ? core.getParameterMinimumValue(i) : 0,
        max: typeof core.getParameterMaximumValue === 'function' ? core.getParameterMaximumValue(i) : 0,
        value:
          typeof core.getParameterDefaultValue === 'function'
            ? core.getParameterDefaultValue(i)
            : 0,
      })
    }
    return out
  }

  // Cubism 2：通过 getModelContext()._$qo 取 param count，_$pb 取 param 数组
  // 每个元素形如 { id: 'PARAM_ANGLE_X' }；min/max 用 getParamMin/Max(index) 取
  // 当前值用 core.getParamFloat(id)
  const ctx = (core as any).getModelContext?.()
  const totalParams: number | undefined = ctx?._$qo
  const params2: Array<{ id: string }> | undefined = ctx?._$pb
  const params: Array<any> | undefined = (core as any)._$MT?._$vo?._$4S
  if (
    typeof totalParams === 'number' &&
    totalParams > 0 &&
    Array.isArray(params2) &&
    params2.length > 0 &&
    Array.isArray(params)
  ) {
    const out: ParamEntry[] = []
    const limit = Math.min(totalParams, params2.length, params.length)
    for (let i = 0; i < limit; i++) {
      const entry = params2[i]
      const id = entry && typeof entry === 'object' && entry.id ? String(entry.id) : ''
      if (!id) continue
      const p = params[i]
      if (!p || typeof p !== 'object') continue
      out.push({
        id,
        min: Number.isFinite(p._$TT) ? p._$TT : 0,
        max: Number.isFinite(p._$LT) ? p._$LT : 0,
        value: Number.isFinite(p._$FS) ? p._$FS : 0,
      })
    }
    return out
  }

  return []
}

function readPartsInternal(model: Live2DModel): PartEntry[] {
  const core: any = (model as any).internalModel?.coreModel
  if (!core) return []

  // Cubism 4：getPartCount / getPartIdByIndex / getPartOpacityByIndex
  // 这条是 Cubism 4 的"按 index 枚举"风格；part id 本身就是显示名
  if (typeof core.getPartCount === 'function' && typeof core.getPartOpacityByIndex === 'function') {
    const count = core.getPartCount()
    if (!Number.isFinite(count) || count <= 0) return []
    const partIds = core._partIds
    if (!Array.isArray(partIds)) return []
    const out: PartEntry[] = []
    for (let i = 0; i < count; i++) {
      const partId = partIds[i]
      if (!partId) continue
      const name = String(partId)
      out.push({
        id: name,
        name,
        value: core.getPartOpacityByIndex(i),
      })
    }
    return out
  }

  // Cubism 2：通过 core._$5S._$F2 数组读取部件；i 本身就是 part id，
  // 显示名必须从 e._$NL.id 读。当前值用 core.getPartsOpacity(i) 读。
  const partsArr: any[] | undefined = (core as any)._$5S?._$F2
  if (Array.isArray(partsArr) && partsArr.length > 0) {
    const out: PartEntry[] = []
    // i 本身就是 part id；显示名从 e._$NL.id 读
    for (let i = 0; i < partsArr.length; i++) {
      const e = partsArr[i]
      const displayName = e?._$NL?.id
      if (typeof displayName !== 'string' || !displayName) continue
      out.push({
        id: displayName,
        name: displayName,
        value: e.visible ? 1 : 0,
      })
    }
    return out
  }

  return []
}
