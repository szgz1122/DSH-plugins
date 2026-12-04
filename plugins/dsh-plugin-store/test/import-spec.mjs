/**
 * 导入规格单测：验证旧备份里只存版本范围的 registry 插件会被补成 name@range，
 * 本地存档会被复制到持久目录并生成 file: 规格。
 * 运行：node test/import-spec.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-import-spec-'))
const HOME = path.join(ROOT, '.dsh')
fs.mkdirSync(path.join(HOME, 'plugin-store'), { recursive: true })
process.env.DSH_HOME = HOME
process.env.DSH_PLUGIN_STORE_TEST = '1'

const moduleUrl = pathToFileURL(
  path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'lib', 'index.js')
).href
const mod = await import(moduleUrl)
const t = mod.__test
assert.ok(t)

/* 旧备份：restore 只有版本范围 */
assert.equal(
  t.resolveImportInstallSpec({ name: '@copylee/dsh-computer-use', restore: '^0.8.1' }, ROOT),
  '@copylee/dsh-computer-use@^0.8.1'
)
assert.equal(t.resolveImportInstallSpec({ name: 'dsh-dock', restore: '0.15.0' }, ROOT), 'dsh-dock@0.15.0')
/* 新备份：已经带 name@range */
assert.equal(
  t.resolveImportInstallSpec({ name: 'dsh-dock', restore: 'dsh-dock@^0.15.0' }, ROOT),
  'dsh-dock@^0.15.0'
)
/* github / file / link 原样透传 */
assert.equal(t.resolveImportInstallSpec({ name: 'x', restore: 'github:a/b' }, ROOT), 'github:a/b')
assert.equal(t.resolveImportInstallSpec({ name: 'x', restore: 'link:C:/a/b' }, ROOT), 'link:C:/a/b')
/* 本地存档：复制到 persistent 目录并返回 file: 规格 */
const work = path.join(ROOT, 'work', 'plugins')
fs.mkdirSync(work, { recursive: true })
const tgz = path.join(work, 'demo-1.0.0.tgz')
fs.writeFileSync(tgz, 'fake-tgz-content')
const spec = t.resolveImportInstallSpec(
  { name: '@local/demo', version: '1.0.0', archive: 'plugins/demo-1.0.0.tgz' },
  path.join(ROOT, 'work')
)
assert.match(spec, /^file:/)
const stablePath = spec.slice(5).replace(/\//g, path.sep)
assert.ok(fs.existsSync(stablePath), 'archive persisted')
assert.ok(stablePath.includes(path.join('plugin-store', 'imported')))
fs.rmSync(path.join(ROOT, 'work'), { recursive: true, force: true })
assert.ok(fs.existsSync(stablePath), 'persistent archive survives work dir cleanup')

fs.rmSync(ROOT, { recursive: true, force: true })
console.log('import-spec: ok (registry name@range, archive persisted to file: spec)')
