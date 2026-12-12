const MIN_ROTATION_RADIUS = 1e-6
const MIN_ARC_RADIANS = 0.04
const FULL_CIRCLE_RADIANS = Math.PI * 2

export interface ContinuousRotationState {
  startDirX: number
  startDirY: number
  prevDirX: number
  prevDirY: number
  delta: number
}

export interface RotationMatrix2D {
  a: number
  b: number
  c: number
  d: number
}

export interface RotationVisualArcParams {
  originX: number
  originY: number
  radius: number
  startDirX: number
  startDirY: number
  delta: number
  matrix?: RotationMatrix2D
}

export interface RotationVisualArcResult {
  start: { x: number; y: number }
  end: { x: number; y: number }
  arc?: string
  arrow?: string
}

export function createContinuousRotationState(dx: number, dy: number): ContinuousRotationState | null {
  const len = Math.hypot(dx, dy)
  if (!Number.isFinite(len) || len < MIN_ROTATION_RADIUS) return null
  const dirX = dx / len
  const dirY = dy / len
  return {
    startDirX: dirX,
    startDirY: dirY,
    prevDirX: dirX,
    prevDirY: dirY,
    delta: 0,
  }
}

/** 按相邻帧方向向量增量累加旋转角，避免 atan2 在 ±180° 处折返跳变 */
export function stepContinuousRotation(state: ContinuousRotationState, dx: number, dy: number): number {
  const len = Math.hypot(dx, dy)
  if (!Number.isFinite(len) || len < MIN_ROTATION_RADIUS) return state.delta
  const curDirX = dx / len
  const curDirY = dy / len
  const cosA = state.prevDirX * curDirX + state.prevDirY * curDirY
  const sinA = state.prevDirX * curDirY - state.prevDirY * curDirX
  state.delta += Math.atan2(sinA, cosA)
  state.prevDirX = curDirX
  state.prevDirY = curDirY
  return state.delta
}

export function resolveRotationAngle(
  startRotation: number,
  rotationDelta: number,
  snapIntervalDeg?: number,
): number {
  const angle = startRotation + rotationDelta
  if (snapIntervalDeg && Number.isFinite(snapIntervalDeg) && snapIntervalDeg > 0) {
    const degrees = (angle * 180) / Math.PI
    return Math.round(degrees / snapIntervalDeg) * snapIntervalDeg * Math.PI / 180
  }
  return angle
}

export function formatSignedDegrees(radians: number, digits = 1): string {
  const deg = (radians * 180) / Math.PI
  const rounded = Number(deg.toFixed(digits))
  if (rounded === 0) return (0).toFixed(digits)
  const text = rounded.toFixed(digits)
  return rounded > 0 ? `+${text}` : text
}

export function buildRotationVisualArc(params: RotationVisualArcParams): RotationVisualArcResult {
  const { originX, originY, radius, startDirX, startDirY, delta, matrix } = params
  const startAngle = Math.atan2(startDirY, startDirX)
  let endAngle = startAngle + delta
  let orientation = 1

  if (matrix) {
    const { a, b, c, d } = matrix
    const determinant = a * d - b * c
    if (Math.abs(determinant) > 1e-10) {
      orientation = determinant < 0 ? -1 : 1
      const x = (d * startDirX - c * startDirY) / determinant
      const y = (-b * startDirX + a * startDirY) / determinant
      const rotatedX = x * Math.cos(delta) - y * Math.sin(delta)
      const rotatedY = x * Math.sin(delta) + y * Math.cos(delta)
      endAngle = Math.atan2(b * rotatedX + d * rotatedY, a * rotatedX + c * rotatedY)
    }
  }

  const start = {
    x: originX + Math.cos(startAngle) * radius,
    y: originY + Math.sin(startAngle) * radius,
  }
  const end = {
    x: originX + Math.cos(endAngle) * radius,
    y: originY + Math.sin(endAngle) * radius,
  }

  const screenTotalDelta = delta * orientation
  const absDelta = Math.abs(screenTotalDelta)
  if (absDelta <= MIN_ARC_RADIANS) {
    return { start, end }
  }

  const direction = Math.sign(screenTotalDelta)
  const sweepFlag = direction > 0 ? 1 : 0
  let arc: string
  if (absDelta >= FULL_CIRCLE_RADIANS - 1e-4) {
    const midX = originX * 2 - start.x
    const midY = originY * 2 - start.y
    arc = `M ${start.x} ${start.y} A ${radius} ${radius} 0 1 ${sweepFlag} ${midX} ${midY} A ${radius} ${radius} 0 1 ${sweepFlag} ${start.x} ${start.y}`
  } else {
    const largeArcFlag = absDelta > Math.PI ? 1 : 0
    arc = `M ${start.x} ${start.y} A ${radius} ${radius} 0 ${largeArcFlag} ${sweepFlag} ${end.x} ${end.y}`
  }

  const tx = -Math.sin(endAngle) * direction
  const ty = Math.cos(endAngle) * direction
  const bx = end.x - tx * 8
  const by = end.y - ty * 8
  const arrow = `${end.x},${end.y} ${bx - ty * 4},${by + tx * 4} ${bx + ty * 4},${by - tx * 4}`

  return { start, end, arc, arrow }
}
