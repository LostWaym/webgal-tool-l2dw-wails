<script setup lang="ts">
/**
 * GIF 渲染模态：配置输出 fps（决定采样步长）/帧范围/尺寸/底色等参数，
 * 点击渲染后逐帧抓取预览视口 → GIF 编码 → 保存对话框选路径落盘。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import ThemeSelect from '../common/ThemeSelect.vue'
import NumberInput from '../common/NumberInput.vue'
import { choosePath } from '../../utils/fileDialog'
import { useMotionGifRenderModal, type GifSizeMode } from '../../composables/useMotionGifRenderModal'
import { useMotionEditorStore, sampleLanim } from '../../stores/motionEditor'
import { useMessage } from '../../composables/useMessage'
import {
  computeSampleFrames,
  effectiveOutFps,
  renderLanimToGif,
} from '../../utils/gifRender'
import type { ParamCalc } from '../../stores/wmdlTypes'
import { SaveGifFileDialog, WriteBase64File } from '../../../wailsjs/go/main/App'

const { state, close, setProgress, resetProgress, getBridge } = useMotionGifRenderModal()
const store = useMotionEditorStore()
const msg = useMessage()

watch(
  () => state.visible,
  (v) => {
    if (v) {
      state.startFrame = 0
      state.endFrame = Math.max(0, store.lanim.durationFrames)
      state.rendering = false
      resetProgress()
    }
  },
)

const animFps = computed(() => store.lanim.fps || 60)
const durationFrames = computed(() => store.lanim.durationFrames)
const effectiveFps = computed(() => effectiveOutFps(animFps.value, state.outFps))
const sampleStep = computed(() => Math.max(1, animFps.value / effectiveFps.value))

const sampleFrames = computed(() =>
  computeSampleFrames(state.startFrame, state.endFrame, animFps.value, state.outFps),
)
const sampleCount = computed(() => sampleFrames.value.length)
const durationSec = computed(() =>
  durationFrames.value > 0 ? (durationFrames.value / animFps.value).toFixed(2) : '0',
)

const sizeModeOptions: Array<{ key: GifSizeMode; label: string }> = [
  { key: 'scale', label: '视口倍率' },
  { key: 'fixedWidth', label: '固定宽度' },
]

const repeatOptions = [
  { value: 0, label: '无限循环' },
  { value: -1, label: '不循环' },
  { value: 3, label: '循环 3 次' },
]
const colorOptions = [256, 128, 64, 32].map(value => ({ value, label: String(value) }))

let activeRender: AbortController | null = null
const writingFile = ref(false)

onBeforeUnmount(() => {
  if (!activeRender) return
  activeRender.abort()
  activeRender = null
  state.rendering = false
  resetProgress()
})

async function onRender() {
  if (activeRender) return
  const bridge = getBridge()
  if (!bridge) {
    msg.error('预览桥接未就绪')
    return
  }
  if (!sampleCount.value) {
    msg.warning('采样帧数为 0，请检查帧范围与输出 fps')
    return
  }
  if (store.playing) store.onPlayheadGrab?.()
  const controller = new AbortController()
  const { signal } = controller
  activeRender = controller
  state.rendering = true
  let saved = false
  const startedPlayhead = store.playhead
  try {
    const vp = bridge.getViewportPixelSize()
    if (!vp) throw new Error('预览尚未加载模型')
    const outputWidth =
      state.sizeMode === 'scale'
        ? Math.max(16, Math.round(vp.width * state.scale))
        : Math.max(16, Math.round(state.fixedWidth))

    const result = await renderLanimToGif(
      bridge,
      store.lanim,
      {
        startFrame: state.startFrame,
        endFrame: state.endFrame,
        animFps: animFps.value,
        outFps: state.outFps,
        outputWidth,
        bgColor: state.bgColor,
        repeat: state.repeat,
        colors: state.colors,
        interframeDiff: state.interframeDiff,
      },
      (p) => setProgress(p.phase, p.percent, p.label),
      signal,
      store.composerDefOf,
    )
    if (!result || signal.aborted) return

    const defaultName = `${store.lanim.name || 'animation'}.gif`
    const picked = await choosePath(() => SaveGifFileDialog(defaultName), 'file', { silentOnCancel: true })
    if (signal.aborted) return
    if (!picked) {
      msg.info('已取消保存（渲染结果已丢弃）')
      return
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const fr = new FileReader()
      fr.onload = () => resolve(fr.result as string)
      fr.onerror = () => reject(fr.error)
      fr.readAsDataURL(result.blob)
    })
    if (signal.aborted) return
    const base64 = dataUrl.split(',')[1] ?? ''
    writingFile.value = true
    await WriteBase64File(picked, base64)
    if (signal.aborted) return
    saved = true
    msg.success(`GIF 已导出：${picked}（${result.frameCount} 帧 / ${result.width}×${result.height}）`)
  } catch (err) {
    if (!signal.aborted) msg.error(`渲染失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    if (activeRender === controller) {
      activeRender = null
      writingFile.value = false
      state.rendering = false
      resetProgress()
      store.playhead = startedPlayhead
      const sampled = sampleLanim(store.lanim, startedPlayhead, store.composerDefOf)
      if (sampled.size) {
        const params: Array<{ id: string; val: number; calc: ParamCalc }> = []
        sampled.forEach((val, id) => params.push({ id, val, calc: 'set' }))
        getBridge()?.applyParameters(params)
      }
      if (signal.aborted) msg.info('渲染已中止')
      if (saved) close()
    }
  }
}

function onAbort() {
  if (!writingFile.value) activeRender?.abort()
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="state.visible" class="mgr-mask" @click.self="close">
        <div class="mgr-modal" @click.stop>
          <header class="mgr-modal__header">
            <h2 class="mgr-modal__title">渲染 GIF</h2>
            <button
              class="mgr-icon-btn"
              aria-label="关闭"
              :disabled="state.rendering"
              @click="close"
            >
              ×
            </button>
          </header>

          <section class="mgr-modal__body">
            <div class="mgr-field">
              <span class="mgr-field__label">输出 fps</span>
              <NumberInput
                v-model="state.outFps"
                plain :precision="null"
                class="mgr-field__input"
                :min="1"
                :max="60"
                :disabled="state.rendering"
              />
              <span class="mgr-field__hint">动画 {{ animFps }}fps → 步长 {{ sampleStep.toFixed(2) }} 帧（实际 {{ Number(effectiveFps.toFixed(2)) }}fps）</span>
            </div>

            <div class="mgr-field">
              <span class="mgr-field__label">帧范围</span>
              <NumberInput
                v-model="state.startFrame"
                plain integer :precision="0"
                class="mgr-field__input mgr-field__input--narrow"
                :min="0"
                :max="durationFrames"
                :disabled="state.rendering"
              />
              <span class="mgr-field__dash">~</span>
              <NumberInput
                v-model="state.endFrame"
                plain integer :precision="0"
                class="mgr-field__input mgr-field__input--narrow"
                :min="0"
                :max="durationFrames"
                :disabled="state.rendering"
              />
              <span class="mgr-field__hint">动画共 {{ durationFrames }} 帧 / {{ durationSec }}s</span>
            </div>

            <div class="mgr-field">
              <span class="mgr-field__label">输出尺寸</span>
              <div class="mgr-seg-list">
                <button
                  v-for="opt in sizeModeOptions"
                  :key="opt.key"
                  type="button"
                  class="mgr-seg-btn"
                  :class="{ 'mgr-seg-btn--active': state.sizeMode === opt.key }"
                  :disabled="state.rendering"
                  @click="state.sizeMode = opt.key"
                >
                  {{ opt.label }}
                </button>
              </div>
              <NumberInput
                v-if="state.sizeMode === 'scale'"
                v-model="state.scale"
                plain :precision="null"
                class="mgr-field__input mgr-field__input--narrow"
                :min="0.1"
                :max="4"
                :step="0.1"
                :disabled="state.rendering"
              />
              <NumberInput
                v-else
                v-model="state.fixedWidth"
                plain integer :precision="0"
                class="mgr-field__input mgr-field__input--narrow"
                :min="16"
                :disabled="state.rendering"
              />
              <span class="mgr-field__hint">{{ state.sizeMode === 'scale' ? '倍' : 'px' }}</span>
            </div>

            <div class="mgr-field">
              <span class="mgr-field__label">底色</span>
              <input v-model="state.bgColor" type="color" class="mgr-color" :disabled="state.rendering" />
              <span class="mgr-field__hint">GIF 不支持半透明，取不透明底色</span>
            </div>

            <div class="mgr-field">
              <span class="mgr-field__label">循环</span>
              <ThemeSelect id="gif-repeat" class="mgr-field__select" :model-value="state.repeat" :options="repeatOptions" :disabled="state.rendering" label="循环" compact @update:model-value="state.repeat = Number($event)" />
            </div>

            <div class="mgr-field">
              <span class="mgr-field__label">色数</span>
              <ThemeSelect id="gif-colors" class="mgr-field__select" :model-value="state.colors" :options="colorOptions" :disabled="state.rendering" label="色数" compact @update:model-value="state.colors = Number($event)" />
              <span class="mgr-field__hint">全动画共享调色板，越少体积越小</span>
            </div>

            <label class="mgr-check">
              <input v-model="state.interframeDiff" class="ui-switch" type="checkbox" role="switch" :disabled="state.rendering" />
              <span>帧间差分（只编码变化像素，体积更小）</span>
            </label>

            <div class="mgr-preview">
              将采样 <b>{{ sampleCount }}</b> 帧（实际 {{ Number(effectiveFps.toFixed(2)) }}fps，每帧 {{ Math.round(1000 / effectiveFps) }}ms）
            </div>

            <div v-if="state.rendering" class="mgr-progress">
              <div class="mgr-progress__bar">
                <div
                  class="mgr-progress__fill"
                  :class="{ 'mgr-progress__fill--encode': state.progressPhase === 'encode' }"
                  :style="{ width: Math.round(state.progressPercent * 100) + '%' }"
                />
              </div>
              <span class="mgr-progress__label">{{ state.progressLabel }}</span>
            </div>
          </section>

          <footer class="mgr-modal__footer">
            <button v-if="!state.rendering" type="button" class="mgr-btn" @click="close">取消</button>
            <button v-else type="button" class="mgr-btn" :disabled="writingFile" @click="onAbort">中止</button>
            <button
              type="button"
              class="mgr-btn mgr-btn--primary"
              :disabled="state.rendering || !sampleCount"
              @click="onRender"
            >
              {{ state.rendering ? '渲染中…' : '开始渲染' }}
            </button>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.15s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

.mgr-mask {
  position: fixed;
  inset: 0;
  background: var(--ui-scrim);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
}

.mgr-modal {
  background: var(--ui-dialog-fill);
  color: var(--ui-text);
  width: min(480px, 92vw);
  border-radius: var(--ui-radius-panel);
  border: 1px solid var(--ui-line);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-shadow: var(--ui-panel-shadow);
}

.mgr-modal__header {
  display: flex;
  align-items: center;
  padding: 12px 16px;
  border-bottom: 1px solid var(--ui-line);
  flex-shrink: 0;
}

.mgr-modal__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  flex: 1;
  color: var(--ui-text);
}

.mgr-icon-btn {
  background-color: transparent;
  border: none;
  color: var(--ui-text);
  font-size: 22px;
  line-height: 1;
  width: 28px;
  height: 28px;
  border-radius: 4px;
  cursor: pointer;
}

.mgr-icon-btn:hover {
  background-color: var(--ui-hover);
  color: var(--ui-text);
}

.mgr-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.mgr-modal__body {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mgr-field {
  display: flex;
  align-items: center;
  gap: 10px;
}

.mgr-field__label {
  width: 72px;
  font-size: 13px;
  color: var(--ui-muted);
  flex-shrink: 0;
}

.mgr-field__input {
  padding: 6px 10px;
  background: var(--ui-field-fill);
  border: 1px solid var(--ui-edge);
  border-radius: 4px;
  color: var(--ui-text);
  font-size: 13px;
  outline: none;
  width: 90px;
}

.mgr-field__input:focus {
  border-color: var(--ui-link);
}

.mgr-field__input:disabled {
  opacity: 0.5;
}

.mgr-field__input--narrow {
  width: 70px;
}
.mgr-field__select { width: 110px; font-size: 13px; }

.mgr-field__dash {
  color: var(--ui-muted);
}

.mgr-field__hint {
  font-size: 12px;
  color: var(--ui-muted);
}

.mgr-seg-list {
  display: flex;
  gap: 0;
}

.mgr-seg-btn {
  padding: 5px 12px;
  background: var(--ui-control);
  border: 1px solid var(--ui-edge);
  color: var(--ui-muted);
  font-size: 12px;
  cursor: pointer;
}

.mgr-seg-btn:first-child {
  border-radius: 4px 0 0 4px;
}

.mgr-seg-btn:last-child {
  border-radius: 0 4px 4px 0;
  border-left: none;
}

.mgr-seg-btn--active {
  background: var(--ui-selected);
  border-color: var(--ui-link);
  color: var(--ui-text);
}

.mgr-seg-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.mgr-color {
  width: 40px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--ui-line);
  border-radius: 4px;
  background: var(--ui-panel);
  cursor: pointer;
}

.mgr-check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--ui-text);
  cursor: pointer;
}

.mgr-check input:disabled {
  opacity: 0.5;
}

.mgr-preview {
  font-size: 13px;
  color: var(--ui-text);
}

.mgr-preview b {
  color: var(--ui-link);
}

.mgr-progress {
  display: flex;
  align-items: center;
  gap: 10px;
}

.mgr-progress__bar {
  flex: 1;
  height: 8px;
  background: var(--ui-panel);
  border-radius: 4px;
  overflow: hidden;
}

.mgr-progress__fill {
  height: 100%;
  background: var(--ui-accent);
  transition: width 0.1s linear;
}

.mgr-progress__fill--encode {
  background: var(--ui-success);
}

.mgr-progress__label {
  font-size: 12px;
  color: var(--ui-muted);
  min-width: 90px;
  text-align: right;
}

.mgr-modal__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--ui-line);
}

.mgr-btn {
  padding: 6px 16px;
  background: var(--ui-control);
  border: 1px solid var(--ui-edge);
  border-radius: 4px;
  color: var(--ui-text);
  font-size: 13px;
  cursor: pointer;
}

.mgr-btn:hover {
  background: var(--ui-hover);
}

.mgr-btn--primary {
  background: var(--ui-accent);
  border-color: var(--ui-link);
  color: var(--ui-on-accent);
}

.mgr-btn--primary:hover {
  background: var(--ui-accent); color: var(--ui-on-accent);
}

.mgr-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
