import { onUnmounted, reactive, readonly, ref, shallowRef } from 'vue'

/**
 * 拖拽滚动，支持惯性滚动。
 *
 * 用法：
 * ```vue
 * <ul v-bind="scrollHandlers" class="is-dragging-scroll">
 *   <li v-for="item in items" @click="onClick(item)">{{ item }}</li>
 * </ul>
 * ```
 *
 * ```ts
 * const { scrollHandlers } = useDraggableScroll({
 *   direction: 'vertical',  // 'vertical' | 'horizontal' | 'both'
 *   sensitivity: 1,         // 滚动灵敏度
 * })
 * ```
 *
 * 拖拽超过 5px 后松开会触发惯性滚动，惯性参数见文件顶部常量。
 */

const THRESHOLD = 5
const FRICTION = 0.98
const MIN_VELOCITY = 0.1
const SPEED_THRESHOLD = 2
const INERTIA_MULTIPLIER = 0.25

interface DraggableScrollOptions {
  direction?: 'vertical' | 'horizontal' | 'both'
  sensitivity?: number
}

export function useDraggableScroll(options: DraggableScrollOptions = {}) {
  const isDragging = ref(false)
  const startPos = reactive({ x: 0, y: 0 })
  const scrollStart = reactive({ left: 0, top: 0 })
  const velocity = reactive({ x: 0, y: 0 })
  let hasDragged = false
  let animFrameId: number | null = null
  let lastMoveTime = 0
  let lastMoveX = 0
  let lastMoveY = 0
  let scrollEl: HTMLElement | null = null
  let clickCleanupTimer: ReturnType<typeof setTimeout> | null = null
  const containerRef = shallowRef<HTMLElement | null>(null)

  function inertiaLoop() {
    if (!scrollEl) return

    scrollEl.scrollTop += velocity.y
    scrollEl.scrollLeft += velocity.x

    velocity.x *= FRICTION
    velocity.y *= FRICTION

    if (Math.abs(velocity.x) < MIN_VELOCITY && Math.abs(velocity.y) < MIN_VELOCITY) {
      velocity.x = 0
      velocity.y = 0
      animFrameId = null
      return
    }

    animFrameId = requestAnimationFrame(inertiaLoop)
  }

  function stopInertia() {
    if (animFrameId !== null) {
      cancelAnimationFrame(animFrameId)
      animFrameId = null
    }
    velocity.x = 0
    velocity.y = 0
  }

  // 滚动容器内通过 [data-key] 定位项并滚到视口（默认居中、平滑滚动）。
  function scrollToItem(
    key: string | number,
    opts?: { block?: ScrollLogicalPosition; behavior?: ScrollBehavior; immediate?: boolean },
  ) {
    stopInertia()
    const el = containerRef.value
    if (!el) return
    const target = el.querySelector<HTMLElement>(`[data-key="${String(key).replace(/"/g, '\\"')}"]`)
    if (!target || target.classList.contains('list-item--empty')) return
    target.scrollIntoView({
      block: opts?.block ?? 'center',
      behavior: opts?.immediate ? 'auto' : opts?.behavior ?? 'smooth',
    })
  }

  function onMouseMove(e: MouseEvent) {
    const now = performance.now()
    const dt = now - lastMoveTime

    if (dt > 0) {
      velocity.x = (lastMoveX - e.clientX) / dt * 16
      velocity.y = (lastMoveY - e.clientY) / dt * 16
    }
    lastMoveTime = now
    lastMoveX = e.clientX
    lastMoveY = e.clientY

    const dx = Math.abs(e.clientX - startPos.x)
    const dy = Math.abs(e.clientY - startPos.y)

    if (!isDragging.value && Math.max(dx, dy) > THRESHOLD) {
      isDragging.value = true
      hasDragged = true
    }

    if (!isDragging.value) return
    if (!scrollEl) return

    const sensitivity = options.sensitivity ?? 1
    const scrollDy = (e.clientY - startPos.y) * sensitivity
    const scrollDx = (e.clientX - startPos.x) * sensitivity

    if (options.direction !== 'horizontal') scrollEl.scrollTop = scrollStart.top - scrollDy
    if (options.direction !== 'vertical') scrollEl.scrollLeft = scrollStart.left - scrollDx
  }

  function onClickCapture(e: MouseEvent) {
    if (hasDragged) {
      e.stopPropagation()
      e.preventDefault()
    }
    hasDragged = false
  }

  function clearClickCapture() {
    document.removeEventListener('click', onClickCapture, true)
    if (clickCleanupTimer !== null) clearTimeout(clickCleanupTimer)
    clickCleanupTimer = null
  }

  function onMouseUp(e: MouseEvent | Event) {
    if (e instanceof MouseEvent && e.button !== 0) return
    isDragging.value = false
    document.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('mouseup', onMouseUp)
    window.removeEventListener('blur', onMouseUp)
    clickCleanupTimer = setTimeout(clearClickCapture, 0)

    velocity.x *= INERTIA_MULTIPLIER
    velocity.y *= INERTIA_MULTIPLIER
    const speed = Math.sqrt(velocity.x ** 2 + velocity.y ** 2)
    if (speed > SPEED_THRESHOLD && scrollEl) {
      animFrameId = requestAnimationFrame(inertiaLoop)
    } else {
      scrollEl = null
    }
  }

  onUnmounted(() => {
    stopInertia()
    clearClickCapture()
    document.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('mouseup', onMouseUp)
    window.removeEventListener('blur', onMouseUp)
  })

  return {
    isDragging: readonly(isDragging),
    containerRef,
    scrollToItem,
    stopInertia,
    scrollHandlers: {
      onMousedown(e: MouseEvent) {
        if (e.button !== 0) return
        hasDragged = false
        stopInertia()
        clearClickCapture()
        const target = e.target
        if (e.defaultPrevented || (target instanceof Element &&
          target.closest('input, textarea, select, button, [contenteditable]:not([contenteditable="false"]), [role="combobox"]'))) return
        document.addEventListener('click', onClickCapture, { capture: true, once: true })
        startPos.x = e.clientX
        startPos.y = e.clientY
        scrollEl = e.currentTarget as HTMLElement
        scrollStart.left = scrollEl.scrollLeft
        scrollStart.top = scrollEl.scrollTop
        lastMoveTime = performance.now()
        lastMoveX = e.clientX
        lastMoveY = e.clientY
        document.addEventListener('mousemove', onMouseMove)
        document.addEventListener('mouseup', onMouseUp)
        window.addEventListener('blur', onMouseUp)
      },
    },
  }
}
