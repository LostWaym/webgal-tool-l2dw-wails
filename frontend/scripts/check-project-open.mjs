// Run with Node 24+: node frontend/scripts/check-project-open.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import { posix, win32 } from 'node:path'
import { test } from 'node:test'

// Use the production chooser, project loader, model builders and path helpers.
// Replace the generated Wails bindings and the UI runtime at the module boundary.
const stubs = {
  'wailsjs/go/main/App': ['PickPreviewProjectFile', 'ReadTextFile', 'ReadModelJsonFile', 'MissingPreviewProjectFiles', 'WriteTextFile', 'SavePreviewProjectFileDialog']
    .map(name => 'export const ' + name + ' = (...args) => globalThis.disk.' + name + '(...args)').join('\n'),
  'stores/previewStore': 'export function useModelStore() {} export function createDefaultTransformState() {return {x:0,y:0,scale:{x:1,y:1},rotation:0}}',
  'composables/useMessage': 'export const useMessage = () => ({info() {}})',
}
registerHooks({
  resolve(specifier, context, next) {
    const key = Object.keys(stubs).find(k => specifier.endsWith('/' + k))
    if (key) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[key]), shortCircuit: true }
    if (specifier.startsWith('.') && !specifier.endsWith('.ts')) specifier += '.ts'
    return next(specifier, context)
  },
})
const { choosePreviewProject, applyPreviewProject } = await import('../src/utils/previewProject.ts')
const transform = { x: 4, y: -3, scale: { x: 2, y: 2 }, rotation: 5 }
const figure = (id, source, paths) => ({
  id, name: id, source, kind: 'live2d', visible: true, state: transform,
  playing: { expression: null, motion: null },
  subModels: paths.map(path => ({ path, offsetX: 3, offsetY: -2 })),
})
const project = models => ({
  format: 'w2proj', version: 1, models, figureGroups: [],
  background: { path: null, state: transform, filter: {}, template: 'bg', transformTemplate: '' },
  stage: { state: transform, filter: {}, transformTemplate: 'stage' },
  camera: transform, guides: [{ axis: 'x', position: 5 }], snapshots: [],
  imageTemplates: { figure: 'image', transform: '' }, filters: {}, focus: {}, blink: {},
})
function fixture(models, root = '/scene', pathApi = posix) {
  const files = new Map(), reads = [], parses = []
  const key = path => {
    const normalized = pathApi.normalize(path)
    return pathApi === win32 ? normalized.replace(/^[a-z]:/i, drive => drive.toUpperCase()) : normalized
  }
  const resolve = path => pathApi.join(root, path)
  const put = (path, data) => files.set(key(resolve(path)), typeof data === 'string' ? data : JSON.stringify(data))
  put('test.w2proj', project(models))
  const read = async (method, path) => {
    reads.push([method, key(path)])
    if (!files.has(key(path))) throw Error('missing file: ' + path)
    return files.get(key(path))
  }
  globalThis.disk = {
    PickPreviewProjectFile: async () => resolve('test.w2proj'),
    ReadTextFile: path => read('ReadTextFile', path),
    ReadModelJsonFile: path => read('ReadModelJsonFile', path),
    MissingPreviewProjectFiles: async paths => paths.filter(path => !files.has(key(path))),
  }
  const parse = JSON.parse
  async function tracked(action) {
    JSON.parse = (text, reviver) => {
      for (const [path, data] of files) if (text === data) parses.push(path)
      return parse(text, reviver)
    }
    try { return await action() } finally { JSON.parse = parse }
  }
  const store = { cameraFrameVisible: true, $reset() {}, $patch(data) { Object.assign(this, data) } }
  async function choose() { return tracked(choosePreviewProject) }
  async function apply(selection) {
    await tracked(() => selection.apply(store))
    return store
  }
  const counts = path => ({
    reads: reads.filter(([, p]) => p === key(resolve(path))).length,
    parses: parses.filter(p => p === key(resolve(path))).length,
  })
  return { put, choose, apply, store, counts, resolve, reads }
}

test('shared model in a WMDL and saved list is read and parsed once through confirmed load', async () => {
  const f = fixture([figure('actor', 'configs/actor.wmdl', ['model/./main.json'])])
  f.put('configs/actor.wmdl', { name: 'nested', figureTemplate: 'figure', transformTemplate: 'move',
    live2dBounds: [1, 2, 3, 4], modelRelativePath: '../model/main.json' })
  f.put('model/main.json', { Version: 3, FileReferences: { Moc: 'main.moc3', Textures: ['texture.png'] } })
  const selection = await f.choose()
  assert.deepEqual(selection.missing, ['/scene/model/main.moc3', '/scene/model/texture.png'])
  const store = await f.apply(selection)
  const { wmdlConfig, wmdlModels } = store.models[0]
  assert.equal(wmdlConfig.name, 'nested')
  assert.equal(wmdlModels[0].jsonAbsPath, '/scene/model/main.json')
  assert.equal(wmdlModels[0].isMoc3, true)
  const state = JSON.stringify(store, (key, value) => key === 'id' && typeof value === 'string' && value.length === 36 ? '<uuid>' : value)
  const digest = createHash('sha256').update(state).digest('hex')
  console.log('loaded store SHA-256:', digest)
  assert.equal(digest, 'ee7a75a10f4cd18a5bf2d389fd1cc027eba37c14271d9f32dec1afffdb57ab28')
  console.log('filesystem calls:', f.reads, 'model totals:', f.counts('model/main.json'))
  assert.deepEqual(f.counts('model/main.json'), { reads: 1, parses: 1 })
  assert.deepEqual(f.counts('configs/actor.wmdl'), { reads: 1, parses: 1 })
})

test('shared descriptions keep independent model data, IDs and offsets; distinct POSIX paths stay distinct', async () => {
  const f = fixture([
    figure('nested', 'configs/a.wmdl', []),
    figure('direct', 'models/a.json', ['/scene/models//./a.json']),
    figure('case', 'models/A.json', []),
    figure('backslash', '/scene/models\\a.json', []),
  ])
  f.put('configs/a.wmdl', { modelRelativePath: '../models/a.json',
    subModels: [{ modelRelativePath: '../models/./a.json', offsetX: 7, offsetY: 8 }] })
  f.put('models/a.json', { version: 2, textures: ['a.png'] })
  f.put('models/A.json', { Version: 3 })
  f.put('models\\a.json', { version: 2, note: 'literal backslash' })
  const selection = await f.choose()
  assert.deepEqual([...new Set(selection.missing.map(path => posix.normalize(path)))], ['/scene/models/a.png'])
  const { models } = await f.apply(selection)
  const [a, b] = models[0].wmdlModels
  assert.notEqual(a.id, b.id)
  assert.deepEqual([a.offsetX, b.offsetX, b.offsetY], [0, 7, 8])
  a.rawJsonObject.textures.push('changed.png')
  assert.deepEqual(b.rawJsonObject.textures, ['a.png'])
  assert.deepEqual(models[1].wmdlModels[0].rawJsonObject.textures, ['a.png'])
  assert.equal(models[2].isMoc3, true)
  assert.equal(models[3].wmdlModels[0].rawJsonObject.note, 'literal backslash')
  for (const path of ['models/a.json', 'models/A.json', 'models\\a.json'])
    assert.deepEqual(f.counts(path), { reads: 1, parses: 1 })
})

test('Windows drive and UNC references use the same resolved spelling across slash styles', async () => {
  for (const root of ['C:\\scene', '\\\\host\\share\\scene', 'C:\\', '\\\\host\\share']) {
    const windowsAlias = win32.join(root, 'models').replaceAll('\\', '/').replace(/^C:/, 'c:') + '/./main.json'
    const f = fixture([figure('alias', 'models/main.json', [windowsAlias])], root, win32)
    f.put('models/main.json', { Version: 3, marker: root })
    await f.apply(await f.choose())
    assert.equal(f.store.models[0].wmdlModels[0].rawJsonObject.marker, root)
    assert.deepEqual(f.counts('models/main.json'), { reads: 1, parses: 1 })
  }
})

test('missing and malformed files preserve fallback and fresh opens observe repairs', async t => {
  t.mock.method(console, 'warn', () => {})
  const f = fixture([figure('fallback', 'bad.wmdl', ['bad.json', 'gone.json', './gone.json'])])
  f.put('bad.wmdl', '{bad wmdl')
  f.put('bad.json', '{bad descriptor')
  const first = await f.choose()
  assert.deepEqual(first.missing, ['/scene/gone.json'])
  await f.apply(first)
  assert.deepEqual(f.store.models[0].wmdlModels.map(item => [item.rawJsonObject, item.offsetX]), [[null, 3], [null, 3], [null, 3]])
  assert.deepEqual(f.counts('bad.json'), { reads: 1, parses: 1 })
  assert.deepEqual(f.counts('gone.json'), { reads: 1, parses: 0 })
  f.put('gone.json', { Version: 3, repaired: true })
  const reopened = await f.choose()
  assert.deepEqual(reopened.missing, [])
  await f.apply(reopened)
  assert.equal(f.store.models[0].wmdlModels[1].rawJsonObject.repaired, true)
  assert.deepEqual(f.counts('gone.json'), { reads: 2, parses: 1 })
})

test('cancelled selection and overlapping opens retain separate snapshots', async () => {
  const f = fixture([figure('direct', 'a.json', ['a.json'])])
  f.put('a.json', { Version: 3, revision: 1 })
  const first = await f.choose()
  globalThis.disk.PickPreviewProjectFile = async () => ''
  assert.equal(await f.choose(), null)
  assert.equal(f.store.models, undefined)
  globalThis.disk.PickPreviewProjectFile = async () => '/scene/test.w2proj'
  f.put('a.json', { Version: 3, revision: 2 })
  const next = await f.choose()
  await f.apply(next)
  assert.equal(f.store.models[0].wmdlModels[0].rawJsonObject.revision, 2)
  await f.apply(first)
  assert.equal(f.store.models[0].wmdlModels[0].rawJsonObject.revision, 1)
  assert.deepEqual(f.counts('a.json'), { reads: 2, parses: 2 })
})

test('parallel fallback reads coalesce before either request finishes', async () => {
  const figures = [figure('recover', 'missing.wmdl', ['models/a.json', 'models/./a.json', 'other/a.json'])]
  const f = fixture(figures, '/')
  f.put('models/a.json', { version: 2, directory: 'models' })
  f.put('other/a.json', { Version: 3, directory: 'other' })
  await applyPreviewProject(f.store, project(figures), '/test.w2proj')
  assert.deepEqual(f.store.models[0].wmdlModels.map(item => item.rawJsonObject.directory), ['models', 'models', 'other'])
  assert.equal(f.counts('models/a.json').reads, 1)
  assert.equal(f.counts('other/a.json').reads, 1)
})

test('invalid project files fail before loading or changing the scene', async () => {
  const f = fixture([])
  f.put('test.w2proj', '{')
  await assert.rejects(f.choose, SyntaxError)
  f.put('test.w2proj', { format: 'unsupported' })
  await assert.rejects(f.choose, /项目格式无效/)
  assert.equal(f.store.models, undefined)
  assert.equal(f.reads.length, 2)
})
