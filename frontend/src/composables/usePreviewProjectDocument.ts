import { computed, ref, shallowRef } from 'vue'
import { SavePreviewProjectFile } from '../../wailsjs/go/main/App'
import { useModelStore } from '../stores/previewStore'
import { choosePreviewProject, choosePreviewSavePath, serializePreviewProject, type SelectedPreviewProject } from '../utils/previewProject'
import { useMessage } from './useMessage'

export type UnsavedChoice = 'save' | 'discard' | 'cancel'

function pathKey(path: string) {
  return /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path) ? path.replace(/\\/g, '/').toLowerCase() : path
}

export function usePreviewProjectDocument(
  ask: () => Promise<UnsavedChoice>,
  load: (candidate: SelectedPreviewProject, checkCurrent: () => void) => Promise<string>,
  hasPendingTransform: () => boolean,
) {
  const store = useModelStore()
  const msg = useMessage()
  const path = ref('')
  const content = computed(() => serializePreviewProject(store, path.value))
  const saved = ref(content.value)
  const dirty = computed(() => content.value !== saved.value)
  const selected = shallowRef<SelectedPreviewProject | null>(null)
  const operation = shallowRef<Promise<boolean>>()
  const busy = computed(() => !!operation.value)
  let closePending = false

  function run(task: () => Promise<boolean>, action: string) {
    if (operation.value) return Promise.resolve(false)
    operation.value = Promise.resolve().then(task).catch(err => {
      msg.error(`${action}失败：${String(err)}`)
      return false
    }).finally(() => { operation.value = undefined })
    return operation.value
  }

  function transformSettled() {
    if (!hasPendingTransform()) return true
    msg.warning('请先按 Enter 确认或 Esc 取消当前变换，再保存项目')
    return false
  }

  async function write(saveAs: boolean) {
    let target = path.value
    if (saveAs || !target) {
      if (!transformSettled()) return false
      target = await choosePreviewSavePath()
    }
    if (!target || !transformSettled()) return false
    const written = target === path.value ? content.value : serializePreviewProject(store, target)
    await SavePreviewProjectFile(target, written)
    path.value = target
    saved.value = written
    if (selected.value && pathKey(selected.value.path) === pathKey(target)) selected.value = null
    msg.success('项目已保存')
    return true
  }

  function save(saveAs = false) {
    return run(() => write(saveAs), '保存项目')
  }

  function choose() {
    return run(async () => {
      const previous = selected.value
      selected.value = null
      const candidate = await choosePreviewProject()
      selected.value = candidate ?? previous
      return !!candidate
    }, '读取项目')
  }

  function guardContent() {
    const before = content.value
    return () => {
      if (content.value !== before) throw new Error('项目又有新修改，请重试')
    }
  }

  async function mayReplace() {
    if (!transformSettled()) return false
    const checkCurrent = guardContent()
    if (!dirty.value) return checkCurrent
    const choice = await ask()
    if (choice === 'cancel') return false
    checkCurrent()
    if (choice === 'discard') return checkCurrent
    try {
      if (!await write(false)) return false
    } catch (err) {
      msg.error(`保存项目失败：${String(err)}`)
      return false
    }
    if (dirty.value) throw new Error('保存期间项目又有新修改，请重试')
    return guardContent()
  }

  function open() {
    return run(async () => {
      if (!selected.value) return false
      const checkCurrent = await mayReplace()
      if (!checkCurrent) return false
      checkCurrent()
      // Saving to the selected file invalidates the copy previewed before the save.
      const candidate = selected.value
      if (candidate) {
        const baseline = await load(candidate, checkCurrent)
        path.value = candidate.path
        saved.value = baseline
        selected.value = null
        msg.success('项目已加载')
      }
      return true
    }, '加载项目')
  }

  async function requestClose(close: () => Promise<void>) {
    if (closePending) return
    closePending = true
    try {
      if (operation.value) await operation.value
      await run(async () => {
        const checkCurrent = await mayReplace()
        if (!checkCurrent) return false
        checkCurrent()
        await close()
        return true
      }, '关闭项目')
    } finally {
      closePending = false
    }
  }

  return { path, dirty, busy, selected, save, choose, open, requestClose }
}

export type PreviewProjectDocument = ReturnType<typeof usePreviewProjectDocument>
