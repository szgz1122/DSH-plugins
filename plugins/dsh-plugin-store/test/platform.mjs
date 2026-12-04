/**
 * 平台逻辑单测：不启动 DSH，只验证路径探测与 os/cpu 判定。
 * 运行：node test/platform.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

process.env.DSH_PLUGIN_STORE_TEST = '1'
const moduleUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'index.js')).href
const loaded = await import(moduleUrl)
const t = loaded.__test
assert.ok(t, '__test export available')

/* os/cpu 判定 */
assert.equal(t.platformAllows(null, 'win32'), true)
assert.equal(t.platformAllows([], 'win32'), true)
assert.equal(t.platformAllows(['win32'], 'win32'), true)
assert.equal(t.platformAllows(['darwin'], 'win32'), false)
assert.equal(t.platformAllows(['!darwin'], 'win32'), true)
assert.equal(t.platformAllows(['!win32'], 'win32'), false)

/* 资源目录探测：必须能在常见布局里找到 resources / Resources 候选 */
if (process.env.DSH_PLUGIN_STORE_TEST_ROOTS !== '0') {
  const roots = t.desktopResourceRoots()
  assert.ok(roots.length >= 4)
  assert.ok(roots.some((root) => /Resources|resources/.test(root)))
  for (const root of roots) assert.equal(path.isAbsolute(root), true)
}

/* POSIX 分支不能再用 cmd.exe */
if (process.env.DSH_PLUGIN_STORE_TEST_POSIX !== '0') {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
  try {
    const invocation = t.cliInvocationFor(['--version'])
    assert.notEqual(invocation.command.toLowerCase(), 'cmd.exe')
    assert.deepEqual(invocation.args, ['--version'])
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true })
  }
}

/* 说明文件内容 */
const notes = t.platformNotesMarkdown({
  createdAt: '2026-11-02T00:00:00.000Z',
  source: { platform: 'win32', arch: 'x64' },
  platformSkipped: [{ name: 'demo-mac-plugin', version: '1.0.0', spec: 'npm:demo', reason: '当前设备 win32/x64 无法加载（要求 平台 darwin）' }],
  plugins: [{ name: 'demo-mac-plugin', version: '1.0.0', platforms: ['darwin'] }]
})
assert.match(notes, /demo-mac-plugin/)
assert.match(notes, /platformSkipped/)

console.log('platform: ok (os/cpu 判定、资源目录、POSIX CLI、平台说明文件)')
