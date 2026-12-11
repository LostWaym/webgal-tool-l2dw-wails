import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = resolve(frontend, '..')
const bindings = join(frontend, 'wailsjs')
const dist = join(frontend, 'dist')
const hadDist = existsSync(dist)
const saved = mkdtempSync(join(frontend, '.wailsjs-check-'))
const previous = join(saved, 'wailsjs')
const placeholder = join(dist, `.bindings-check-${randomUUID()}`)
let isolated = false
let passed = false

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: false })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status ?? result.signal}`)
}

try {
  if (existsSync(bindings)) renameSync(bindings, previous)
  isolated = true
  // go:embed needs a file even before the first frontend build.
  mkdirSync(dist, { recursive: true })
  writeFileSync(placeholder, '', { flag: 'wx' })
  run('wails', ['generate', 'module'], root)
  for (const file of ['go/models.ts', 'go/main/App.d.ts', 'go/main/App.js', 'runtime/runtime.d.ts']) {
    if (!existsSync(join(bindings, file))) throw new Error(`Missing generated binding: ${file}`)
  }
  run(process.execPath, [join(frontend, 'node_modules/typescript/bin/tsc'), '--project', 'tsconfig.bindings.json'], frontend)
  const app = readFileSync(join(bindings, 'go/main/App.d.ts'), 'utf8')
  if (/\b[Ss]erveFile\b/.test(app)) throw new Error('Go-only asset handler leaked into App bindings')
  if (!/export function AppMode\(/.test(app)) throw new Error('Expected App API is missing')
  passed = true
  console.log('Clean Wails generation and raw tsc passed; Go-only asset handler is absent.')
} finally {
  if (isolated && !passed) {
    rmSync(bindings, { recursive: true, force: true })
    if (existsSync(previous)) renameSync(previous, bindings)
  }
  rmSync(saved, { recursive: true, force: true })
  rmSync(placeholder, { force: true })
  if (!hadDist && existsSync(dist)) rmdirSync(dist)
}
