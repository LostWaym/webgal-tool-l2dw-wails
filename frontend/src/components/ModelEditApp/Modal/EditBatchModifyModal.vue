<script setup lang="ts">
import NumberInput from '../../common/NumberInput.vue'
import { computed, ref, watch } from 'vue'
import ThemeSelect from '../../common/ThemeSelect.vue'
import { choosePath } from '../../../utils/fileDialog'
import {
  PickMotionFile,
  PickExpressionFile,
  PickDirectory,
} from '../../../../wailsjs/go/main/App'
import { useWmdlModelEditorStore, type ScannedEntry } from '../../../stores/wmdlModelEditor'
import { useBatchModifyModal } from '../../../composables/useBatchModifyModal'
import { useFilteredSelection } from '../../../composables/useFilteredSelection'
import { useMessage } from '../../../composables/useMessage'
import {
  modifyMtnFiles,
  modifyExpFiles,
  type CalcKind,
  type BatchModifyFailed,
} from '../../../utils/mtnExpMdf'

type Mode = 'file' | 'folder'
type Action = 'set' | 'remove' | 'applyCalcOne' | 'applyCalcAll'

/**
 * 全屏"批量修改动作/表情"模态。
 *
 * 两种选择模式：
 *   - file: 选 1 个 .mtn / .exp.json，写回原文件；
 *   - folder: 选目录，扫描所有 .mtn / .exp.json，用户勾选 → 批量写回。
 *
 * 表单：
 *   - 动作 (motion)：
 *       action = set | remove
 *       字段：参数名、参数值
 *   - 表情 (expression)：
 *       action = set | remove | applyCalcOne | applyCalcAll
 *       字段：参数名、参数值、calc 枚举
 *
 * 写入策略：
 *   - 每个文件独立 try/catch；
 *   - 全部跑完后用 useMessage 弹「批量修改完成：成功 N 个，失败 M 个」，
 *     失败文件列表写入 console.error。
 */

const store = useWmdlModelEditorStore()
const modal = useBatchModifyModal()
const msg = useMessage()

const mode = ref<Mode>('file')
const filePath = ref<string>('')
const folder = ref<string>('')
const entries = ref<ScannedEntry[]>([])
const busy = ref(false)
const errorMsg = ref<string>('')
const failures = ref<BatchModifyFailed[]>([])
const resultSummary = ref('')
let opSequence = 0
const paramCandidates = computed(() => [...new Set(store.currentWmdl.models.flatMap(model =>
  model.initParams.map(param => param.id)))].sort())
const scanSubfolders = ref(true)

const paramName = ref<string>('')
const paramValue = ref<number>(0)
const calc = ref<CalcKind>('none')
const action = ref<Action>('set')
const calcOptions: Array<{ value: CalcKind; label: string }> = [
  { value: 'none', label: '无' }, { value: 'add', label: 'add' },
  { value: 'mult', label: 'mult' }, { value: 'set', label: 'set' },
]

const kindLabel = computed(() => (modal.state.kind === 'motion' ? '动作' : '表情'))

const filteredEntries = computed(() => entries.value.filter((e) => e.kind === modal.state.kind))

const { selected, allFilteredSelected, isSelected, toggleOne, toggleAllFiltered } = useFilteredSelection(filteredEntries)

const candidateCount = computed(() => filteredEntries.value.length)
const selectedCount = computed(() => filteredEntries.value.filter((e) => selected.value.has(e.absPath)).length)

const isExpression = computed(() => modal.state.kind === 'expression')
const actionOptions = computed<Array<{ value: Action; label: string }>>(() => [
  { value: 'set', label: '设定' }, { value: 'remove', label: '移除' },
  ...(isExpression.value ? [{ value: 'applyCalcOne' as Action, label: '应用 calc 到当前参数' }, { value: 'applyCalcAll' as Action, label: '应用 calc 到所有参数' }] : []),
])

// 字段按 action 显隐：
//   - 动作 (motion)：总是显示参数名 + 参数值
//   - 表情 (expression)：
//       set            → 参数名 + 参数值 + calc
//       remove         → 仅参数名
//       applyCalcOne   → 参数名 + calc
//       applyCalcAll   → 仅 calc
const showParamName = computed(() => {
  if (modal.state.kind === 'motion') return true
  return action.value !== 'applyCalcAll'
})

const showParamValue = computed(() => {
  if (modal.state.kind === 'motion') return true
  return action.value === 'set'
})

const showCalc = computed(() => {
  if (modal.state.kind !== 'expression') return false
  return action.value !== 'remove'
})

const confirmDisabled = computed(() => {
  if (busy.value) return true
  if (showParamValue.value && !Number.isFinite(paramValue.value)) return true
  if (showParamName.value && !paramName.value.trim()) return true
  if (mode.value === 'file') return !filePath.value
  return selectedCount.value === 0
})

watch(
  () => [modal.state.visible, modal.state.kind] as const,
  ([visible]) => {
    opSequence++
    busy.value = false
    if (visible) {
      mode.value = 'file'
      filePath.value = ''
      folder.value = ''
      entries.value = []
      selected.value = new Set()
      paramName.value = ''
      paramValue.value = 0
      calc.value = 'none'
      action.value = 'set'
      errorMsg.value = ''
      failures.value = []
      resultSummary.value = ''
      scanSubfolders.value = true
    }
  },
)

async function pickSingleFile() {
  if (busy.value) return
  const sequence = ++opSequence
  const kind = modal.state.kind
  busy.value = true
  errorMsg.value = ''
  failures.value = []
  resultSummary.value = ''
  try {
    const picked =
      await choosePath(() => kind === 'motion' ? PickMotionFile() : PickExpressionFile())
    if (sequence !== opSequence || !modal.state.visible || modal.state.kind !== kind) return
    if (!picked) return
    filePath.value = picked
  } catch (e: any) {
    if (sequence !== opSequence) return
    console.error('pick file failed', e)
    errorMsg.value = String(e?.message ?? e)
  } finally {
    if (sequence === opSequence) busy.value = false
  }
}

async function pickFolder() {
  if (busy.value) return
  const sequence = ++opSequence
  const kind = modal.state.kind
  busy.value = true
  errorMsg.value = ''
  let pickedDir = ''
  try {
    const dir = await choosePath(() => PickDirectory(kind), 'directory')
    if (sequence !== opSequence || !modal.state.visible || modal.state.kind !== kind) return
    if (!dir) return
    pickedDir = dir
    folder.value = dir
  } catch (e: any) {
    if (sequence !== opSequence) return
    console.error('pick folder failed', e)
    errorMsg.value = String(e?.message ?? e)
    return
  } finally {
    if (sequence === opSequence) busy.value = false
  }
  if (pickedDir && sequence === opSequence) {
    await doScan(pickedDir)
  }
}

async function doScan(dir: string) {
  if (!dir || busy.value) return
  const sequence = ++opSequence
  const kind = modal.state.kind
  busy.value = true
  errorMsg.value = ''
  try {
    const list = await store.scanDirectory(dir, '', scanSubfolders.value)
    if (sequence !== opSequence || !modal.state.visible || modal.state.kind !== kind) return
    entries.value = list
    selected.value = new Set(
      list.filter((e) => e.kind === kind).map((e) => e.absPath),
    )
  } catch (e: any) {
    if (sequence !== opSequence) return
    console.error('scan failed', e)
    errorMsg.value = String(e?.message ?? e)
  } finally {
    if (sequence === opSequence) busy.value = false
  }
}

async function onRescan() {
  await doScan(folder.value)
}

watch(scanSubfolders, () => {
  if (folder.value && mode.value === 'folder') doScan(folder.value)
})

watch(mode, (m) => {
  errorMsg.value = ''
  if (m === 'file') {
    entries.value = []
    selected.value = new Set()
  } else {
    filePath.value = ''
  }
})

async function onConfirm() {
  if (confirmDisabled.value) return
  const sequence = ++opSequence
  const kind = modal.state.kind
  const name = paramName.value.trim()
  const value = Number(paramValue.value)

  busy.value = true
  errorMsg.value = ''
  failures.value = []
  resultSummary.value = ''
  try {
    if (kind === 'motion') {
      const paths =
        mode.value === 'file'
          ? [filePath.value]
          : filteredEntries.value.filter((e) => selected.value.has(e.absPath)).map((e) => e.absPath)
      if (paths.length === 0) return
      const res = await modifyMtnFiles(paths, {
        paramName: name,
        paramValue: value,
        action: action.value as 'set' | 'remove',
      })
      if (sequence !== opSequence) return
      finishWithResult(res)
    } else {
      const paths =
        mode.value === 'file'
          ? [filePath.value]
          : filteredEntries.value.filter((e) => selected.value.has(e.absPath)).map((e) => e.absPath)
      if (paths.length === 0) return
      const res = await modifyExpFiles(paths, {
        calc: calc.value,
        paramName: name,
        paramValue: value,
        action: action.value,
      })
      if (sequence !== opSequence) return
      finishWithResult(res)
    }
  } finally {
    if (sequence === opSequence) busy.value = false
  }
}

function finishWithResult(res: { ok: number; failed: { path: string; error: string }[] }) {
  failures.value = res.failed
  resultSummary.value = `批量修改完成：成功 ${res.ok} 个，失败 ${res.failed.length} 个`
  if (res.failed.length) msg.warning(resultSummary.value)
  else msg.success(resultSummary.value)
  // 保持模态打开，便于用户连续微调后再次应用。
}

function onClose() {
  modal.close()
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="modal.state.visible" class="batch-modal-mask" @click.self="onClose">
        <div class="ui-dialog batch-modal">
          <header class="batch-modal__header">
            <h2 class="batch-modal__title">批量修改{{ kindLabel }}</h2>
            <button class="icon-btn" aria-label="关闭" @click="onClose">×</button>
          </header>

          <section class="batch-modal__path-row">
            <div class="mode-toggle">
              <button
                class="mode-btn"
                :class="{ 'is-active': mode === 'file' }"
                @click="mode = 'file'"
              >
                选择单个文件
              </button>
              <button
                class="mode-btn"
                :class="{ 'is-active': mode === 'folder' }"
                @click="mode = 'folder'"
              >
                选择文件夹
              </button>
            </div>
          </section>

          <section class="batch-modal__path-row">
            <template v-if="mode === 'file'">
              <input
                v-model="filePath"
                type="text"
                class="path-input"
                placeholder="选择单个 .mtn / .exp.json 文件路径…"
              />
              <button class="op-btn" :disabled="busy" @click="pickSingleFile">选择文件</button>
            </template>
            <template v-else>
              <input
                v-model="folder"
                type="text"
                class="path-input"
                placeholder="选择文件夹路径…"
              />
              <button class="op-btn" :disabled="busy" @click="pickFolder">打开文件夹</button>
              <button class="op-btn" :disabled="busy || !folder" @click="onRescan">重新扫描</button>
              <label class="config-field config-field--inline">
                <input v-model="scanSubfolders" class="ui-switch" type="checkbox" role="switch" />
                <span>递归扫描子文件夹</span>
              </label>
            </template>
          </section>

          <section class="batch-modal__config">
            <div class="config-row">
              <label v-if="showParamName" class="config-field">
                <span>参数名</span>
                <input
                  v-model="paramName"
                  type="text"
                  class="mini-input"
                  placeholder="如 PARAM_ANGLE_X"
                  list="model-editor-parameter-candidates"
                />
              </label>
              <datalist id="model-editor-parameter-candidates">
                <option v-for="name in paramCandidates" :key="name" :value="name" />
              </datalist>
              <label v-if="showParamValue" class="config-field">
                <span>参数值</span>
                <NumberInput
                  v-model="paramValue"
                  plain :precision="null"
                  :step="0.01"
                  class="mini-input"
                />
              </label>
              <label v-if="showCalc" class="config-field">
                <span>calc</span>
                <ThemeSelect id="batch-calc" class="mini-select" :model-value="calc" :options="calcOptions" label="calc" compact @update:model-value="calc = $event as CalcKind" />
              </label>
              <label class="config-field">
                <span>动作</span>
                <ThemeSelect id="batch-action" class="mini-select" :model-value="action" :options="actionOptions" label="动作" compact @update:model-value="action = $event as Action" />
              </label>
            </div>
          </section>

          <section class="batch-modal__body">
            <div v-if="errorMsg" class="error-msg">{{ errorMsg }}</div>
            <div v-if="resultSummary" class="result-summary" role="status">{{ resultSummary }}</div>
            <ul v-if="failures.length" class="failure-list">
              <li v-for="failure in failures" :key="failure.path"><strong>{{ failure.path }}</strong><br />{{ failure.error }}</li>
            </ul>
            <template v-if="mode === 'folder'">
              <div v-if="candidateCount === 0" class="empty-hint">
                {{ folder ? '未找到可修改的' + kindLabel + '文件' : '请选择文件夹' }}
              </div>
              <div v-else class="list-toolbar-row">
                <label class="select-all">
                  <input
                    type="checkbox"
                    :checked="allFilteredSelected"
                    @change="toggleAllFiltered"
                  />
                  <span>全选（{{ candidateCount }} 项） · 已选 {{ selectedCount }}</span>
                </label>
              </div>
              <ul v-if="candidateCount" class="entry-list">
                <li
                  v-for="entry in filteredEntries"
                  :key="entry.absPath"
                  class="entry-row"
                  :class="{ 'is-selected': isSelected(entry.absPath) }"
                  @click="toggleOne(entry.absPath)"
                >
                  <input
                    type="checkbox"
                    :checked="isSelected(entry.absPath)"
                    @click.stop="toggleOne(entry.absPath)"
                  />
                  <div class="entry-row__main">
                    <div class="entry-row__name">{{ entry.name }}</div>
                    <div class="entry-row__path" :title="entry.absPath">
                      {{ entry.relPath || entry.absPath }}
                    </div>
                  </div>
                </li>
              </ul>
            </template>
            <template v-else>
              <div v-if="!filePath" class="empty-hint">请选择单个 {{ kindLabel }} 文件</div>
              <div v-else class="single-file-hint">
                将修改并写回：
                <span class="single-file-hint__path" :title="filePath">{{ filePath }}</span>
              </div>
            </template>
          </section>

          <footer class="batch-modal__footer">
            <button class="op-btn" @click="onClose">关闭</button>
            <button
              class="op-btn op-btn--primary"
              :disabled="confirmDisabled"
              @click="onConfirm"
            >
              应用
            </button>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.result-summary { padding: 8px 0; color: var(--ui-text); }
.failure-list { padding: 8px 8px 8px 24px; margin: 0 0 12px; color: var(--ui-danger); background: var(--ui-panel-tint-danger); border: 1px solid var(--ui-danger); border-radius: var(--ui-radius-compact); font-size: 12px; overflow-wrap: anywhere; }
.failure-list li + li { margin-top: 8px; }
.batch-modal-mask {
  position: fixed;
  inset: 0;
  background: var(--ui-scrim);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
}

.batch-modal {
  background: var(--ui-dialog-fill);
  color: var(--ui-text);
  width: min(720px, 90vw);
  height: min(640px, 90vh);
  border-radius: var(--ui-radius-panel);
  border: 1px solid var(--ui-line);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-shadow: var(--ui-panel-shadow);
}

.batch-modal__header {
  display: flex;
  align-items: center;
  padding: 12px 16px;
  border-bottom: 1px solid var(--ui-line);
  flex-shrink: 0;
}

.batch-modal__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  flex: 1;
}

.icon-btn {
  background: transparent;
  border: none;
  color: var(--ui-muted);
  font-size: 22px;
  line-height: 1;
  width: 28px;
  height: 28px;
  border-radius: 4px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.icon-btn:hover {
  background: var(--ui-hover);
  color: var(--ui-text);
}

.batch-modal__path-row {
  display: flex;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--ui-line);
  flex-shrink: 0;
  align-items: center;
}

.mode-toggle {
  display: inline-flex;
  background: var(--ui-well);
  border: 1px solid var(--ui-edge);
  border-radius: 4px;
  overflow: hidden;
}

.mode-btn {
  padding: 6px 12px;
  background: transparent;
  border: none;
  color: var(--ui-text);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.mode-btn:hover {
  background: var(--ui-control);
}

.mode-btn.is-active {
  background: var(--ui-accent);
  color: var(--ui-on-accent);
}

.path-input {
  flex: 1;
  padding: 8px 10px;
  background: var(--ui-well);
  border: 1px solid var(--ui-edge);
  border-radius: 4px;
  color: var(--ui-text);
  font-size: 13px;
  font-family: ui-monospace, SFMono-Regular, monospace;
}

.path-input:focus {
  outline: none;
  border-color: var(--ui-link);
}

.batch-modal__config {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--ui-line);
  flex-shrink: 0;
}

.config-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.config-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ui-text);
}

.config-field--inline {
  cursor: pointer;
  user-select: none;
}

.mini-input {
  width: 120px;
  padding: 4px 8px;
  background: var(--ui-field-fill);
  border: 1px solid var(--ui-edge);
  border-radius: 4px;
  color: var(--ui-text);
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, monospace;
}

.mini-input:focus {
  outline: none;
  border-color: var(--ui-link);
}

.mini-select { width: 120px; font-size: 12px; }

.batch-modal__body {
  flex: 1;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  padding: 0;
}

.batch-modal__body .list-toolbar-row {
  padding: 8px 16px;
  border-bottom: 1px solid var(--ui-line);
  flex-shrink: 0;
}

.select-all {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ui-text);
  cursor: pointer;
  user-select: none;
}

.entry-list {
  list-style: none;
  margin: 0;
  padding: 4px 0;
  overflow-y: auto;
  flex: 1;
}

.entry-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  cursor: pointer;
  transition: background 0.12s ease;
}

.entry-row:hover {
  background: var(--ui-control);
}

.entry-row.is-selected {
  background: var(--ui-selected);
}

.entry-row__main {
  flex: 1;
  min-width: 0;
}

.entry-row__name {
  font-size: 13px;
  color: var(--ui-text);
}

.entry-row__path {
  font-size: 11px;
  color: var(--ui-muted);
  font-family: ui-monospace, SFMono-Regular, monospace;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.single-file-hint {
  margin: auto;
  padding: 24px;
  color: var(--ui-text);
  font-size: 13px;
  text-align: center;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.single-file-hint__path {
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 12px;
  color: var(--ui-muted);
  word-break: break-all;
}

.batch-modal__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--ui-line);
  flex-shrink: 0;
}

.op-btn {
  padding: 8px 14px;
  background: var(--ui-control);
  color: var(--ui-text);
  border: 1px solid var(--ui-edge);
  border-radius: 4px;
  cursor: pointer;
  font-size: 13px;
  transition: background 0.12s ease;
}

.op-btn:hover:not(:disabled) {
  background: var(--ui-hover);
}

.op-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.op-btn--primary {
  background: var(--ui-accent);
  border-color: var(--ui-link);
  color: var(--ui-on-accent);
}

.op-btn--primary:hover:not(:disabled) {
  background: var(--ui-accent-hover); color: var(--ui-on-accent);
}

.empty-hint {
  margin: auto;
  padding: 24px;
  color: var(--ui-muted);
  font-size: 13px;
  text-align: center;
}

.error-msg {
  margin: 8px 16px;
  padding: 8px 12px;
  background: var(--ui-panel-tint-danger);
  border: 1px solid var(--ui-danger);
  border-radius: 4px;
  color: var(--ui-danger);
  font-size: 12px;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.15s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
