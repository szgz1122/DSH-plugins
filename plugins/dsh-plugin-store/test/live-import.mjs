/**
 * 端到端验证「加载配置」：
 *   1) 在临时 DSH_HOME 里造空白 desktop profile
 *   2) 合成一份含真实小插件（dsh-startup-screen）的备份 zip
 *   3) 通过 /import/upload + /import/apply 恢复，并确认组合校验通过
 *   4) 再导入一份 patch 非法的备份，确认会回滚且 profile 不被写坏
 *
 * 运行：node test/live-import.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-import-live-'))
const HOME = path.join(ROOT, '.dsh')
const PROFILE = path.join(HOME, 'profiles', 'desktop')
fs.mkdirSync(PROFILE, { recursive: true })
fs.writeFileSync(
  path.join(PROFILE, 'package.json'),
  JSON.stringify(
    {
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: {},
      dsh: {
        profile: {
          bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-experimental-auto-review']
        }
      }
    },
    null,
    2
  )
)
fs.writeFileSync(path.join(PROFILE, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')

process.env.DSH_HOME = HOME
/* 测试环境用一份最小的「运行时包」目录，让 core bundle 的可解析性校验可复现 */
const fakeRuntime = path.join(ROOT, 'runtime', 'node_modules')
for (const name of ['dsh-base', 'dsh-web-app', 'dsh-experimental-auto-review']) {
  const dir = path.join(fakeRuntime, '@deepseek-ai', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}`, version: '0.0.0' }))
}
process.env.DSH_RUNTIME_MODULES = fakeRuntime
/* 让 fallback 的 `cmd /c dsh` 能找到桌面版运行时里的 dsh.cmd */
try {
  const bin = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin')
  if (fs.existsSync(path.join(bin, 'dsh.cmd'))) process.env.PATH = `${bin};${process.env.PATH || ''}`
} catch {
  /* ignore */
}
const routes = []
const ctx = {
  get: (name) =>
    name === 'webServer'
      ? { register: (route) => { routes.push(route); return () => {} }, tapIndex: () => () => {} }
      : name === 'connection'
        ? { requestRejection: () => undefined }
        : undefined,
  effect() {},
  logger: { info() {}, warn() {} }
}
const store = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'index.js')
const { apply } = await import(`file://${store.replace(/\\/g, '/')}`)
apply(ctx)

function makeReq(url, method = 'GET', body) {
  const handlers = new Map()
  const req = {
    url,
    method,
    on(event, callback) {
      handlers.set(event, [...(handlers.get(event) || []), callback])
      return this
    },
    destroy() {},
    pipe(destination) {
      if (body !== undefined) destination.write(Buffer.isBuffer(body) ? body : Buffer.from(String(body)))
      destination.end()
      return destination
    }
  }
  if (body !== undefined) {
    queueMicrotask(() => {
      for (const callback of handlers.get('data') || []) callback(Buffer.isBuffer(body) ? body : Buffer.from(String(body)))
      for (const callback of handlers.get('end') || []) callback()
    })
  }
  return req
}

async function call(routePath, { method = 'GET', body } = {}) {
  const pathname = routePath.split('?')[0]
  const route = routes.find((item) => item.path === pathname)
  assert.ok(route, `route ${pathname}`)
  const res = {
    statusCode: 200,
    body: '',
    writeHead(code) {
      this.statusCode = code
    },
    end(chunk) {
      if (chunk !== undefined) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    }
  }
  await route.handler(makeReq(routePath, method, body), res)
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null }
}

function makeZip(name, { patch, bundles, plugins, userSetting }) {
  const dir = fs.mkdtempSync(path.join(ROOT, `zip-${name}-`))
  const pluginDir = path.join(dir, 'plugins')
  fs.mkdirSync(pluginDir, { recursive: true })
  if (plugins && plugins.length) {
    fs.copyFileSync(plugins[0].source, path.join(pluginDir, 'startup.tgz'))
  }
  fs.mkdirSync(path.join(dir, 'profile'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'profile', 'cordis.patch.yml'), patch, 'utf8')
  const settings = [
    { archive: 'profile/cordis.patch.yml', target: '~/.dsh/profiles/desktop/cordis.patch.yml', kind: 'profile', size: Buffer.byteLength(patch) }
  ]
  if (userSetting) {
    fs.mkdirSync(path.join(dir, 'settings'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'settings', userSetting.file), userSetting.content, 'utf8')
    settings.push({
      archive: `settings/${userSetting.file}`,
      target: `~/.dsh/${userSetting.file}`,
      kind: 'user',
      size: Buffer.byteLength(userSetting.content)
    })
  }
  const doc = {
    format: 'dsh-client-backup',
    formatVersion: 1,
    createdAt: new Date().toISOString(),
    source: { hostname: 'live-test', platform: process.platform, dshVersion: '0.2.1-rc.3', profile: 'desktop', dshHome: HOME },
    options: { mode: 'normal', includeSecrets: false, includeLocalPlugins: true },
    profile: { name: 'desktop', bundles, dependencies: {} },
    plugins: plugins || [],
    settings,
    warnings: [],
    restore: { steps: [] }
  }
  fs.writeFileSync(path.join(dir, 'backup.json'), JSON.stringify(doc, null, 2), 'utf8')
  const zip = path.join(ROOT, `${name}.zip`)
  const tar = spawnSync('tar', ['-a', '-c', '-f', zip, '-C', dir, '.'], { encoding: 'utf8' })
  assert.equal(tar.status, 0, tar.stderr)
  return fs.readFileSync(zip)
}

const startupTgz = path.join(os.homedir(), '.dsh', 'plugins', 'dsh-startup-screen-1.1.1.tgz')
assert.ok(fs.existsSync(startupTgz), 'startup-screen tarball exists')

/* 1) 合法备份：安装 dsh-startup-screen + 写 patch + 组合校验 */
const validZip = makeZip('valid', {
  patch: '[]\n',
  bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-startup-screen'],
  plugins: [
    {
      name: 'dsh-startup-screen',
      version: '1.1.1',
      spec: `file:${startupTgz}`,
      kind: 'local-tarball',
      enabled: true,
      bundle: true,
      archive: 'plugins/startup.tgz',
      restore: 'plugins/startup.tgz',
      source: startupTgz
    },
    {
      name: 'fake-mac-only',
      version: '1.0.0',
      spec: 'npm:fake-mac-only@1.0.0',
      restore: 'npm:fake-mac-only@1.0.0',
      kind: 'npm',
      enabled: false,
      bundle: true,
      platforms: ['darwin']
    }
  ]
})
const upload = await call('/dsh-plugin-store/import/upload?name=valid.zip', { method: 'POST', body: validZip })
assert.equal(upload.status, 200, upload.body && upload.body.error)
assert.equal(upload.body.preview.plugins, 2)
const applyPromise = call('/dsh-plugin-store/import/apply', {
  method: 'POST',
  body: JSON.stringify({ id: upload.body.id })
})
let applySettled = false
applyPromise.finally(function () {
  applySettled = true
})
const observedImportProgress = []
for (let index = 0; index < 300 && !applySettled; index += 1) {
  const snapshot = await call('/dsh-plugin-store/import/progress')
  if (snapshot.body && snapshot.body.progress) observedImportProgress.push(snapshot.body.progress)
  await new Promise((resolve) => setTimeout(resolve, 60))
}
const applied = await applyPromise
assert.equal(applied.status, 200)
assert.equal(applied.body.ok, true, JSON.stringify(applied.body))
assert.ok(
  observedImportProgress.some((item) => item.active === true && Number(item.percent) > 0 && Number(item.percent) < 100),
  '导入期间能拿到真实进度（不是摆设）'
)
assert.ok(applied.body.installed.includes('dsh-startup-screen'))
assert.equal(applied.body.validation.skipped, false)
const manifest = JSON.parse(fs.readFileSync(path.join(PROFILE, 'package.json'), 'utf8'))
assert.ok(manifest.dependencies['dsh-startup-screen'], 'plugin installed into manifest')
assert.ok(manifest.dsh.profile.bundles.includes('dsh-startup-screen'), 'bundle applied')
/* 平台不兼容的插件：不安装、不进 bundles，但保留在 platformSkipped + 说明文件 */
assert.equal(applied.body.platformSkipped.length, 1, JSON.stringify(applied.body.platformSkipped))
assert.equal(applied.body.platformSkipped[0].name, 'fake-mac-only')
assert.ok(Array.isArray(manifest.dsh.profile.platformSkipped), 'platformSkipped kept in manifest')
assert.ok(manifest.dsh.profile.platformSkipped.some((item) => item.name === 'fake-mac-only'))
assert.ok(!manifest.dsh.profile.bundles.includes('fake-mac-only'), 'platform-skipped not in bundles')
assert.ok(!manifest.dependencies['fake-mac-only'], 'platform-skipped not installed')
assert.ok(applied.body.notesFile && fs.existsSync(applied.body.notesFile), 'notes file written')
assert.match(fs.readFileSync(applied.body.notesFile, 'utf8'), /fake-mac-only/)
/* 再次导出时平台跳过的插件必须还在（不丢插件） */
const plan = await call('/dsh-plugin-store/backup/plan')
assert.equal(plan.status, 200, plan.body && plan.body.error)
assert.ok(plan.body.plan.plugins >= 1)
assert.ok(
  plan.body.plan.platformSkipped && plan.body.plan.platformSkipped.some((item) => item.name === 'fake-mac-only'),
  'plan keeps platform-skipped plugin'
)
/* 真正导出一份 zip：必须带 PLATFORM-NOTES.md，且 backup.json 里保留 skip 记录 */
const exported = await call('/dsh-plugin-store/backup/export', {
  method: 'POST',
  body: JSON.stringify({ dir: ROOT, mode: 'normal', includeLocal: true })
})
assert.equal(exported.status, 200, exported.body && exported.body.error)
assert.ok(exported.body.path && fs.existsSync(exported.body.path))
const listing = spawnSync('tar', ['-tf', exported.body.path], { encoding: 'utf8' })
assert.match(listing.stdout, /PLATFORM-NOTES\.md/)
const notes = spawnSync('tar', ['-xOf', exported.body.path, 'PLATFORM-NOTES.md'], { encoding: 'utf8' }).stdout
assert.match(notes, /fake-mac-only/)
const docRaw = spawnSync('tar', ['-xOf', exported.body.path, 'backup.json'], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024
}).stdout
const exportedDoc = JSON.parse(docRaw)
assert.ok(exportedDoc.plugins.some((item) => item.name === 'fake-mac-only' && item.platformSkipped === true))
assert.ok(exportedDoc.platformSkipped.some((item) => item.name === 'fake-mac-only'))
fs.rmSync(exported.body.path, { force: true })
const backupProgress = await call('/dsh-plugin-store/backup/progress')
assert.equal(backupProgress.body.progress.active, false)
assert.equal(backupProgress.body.progress.percent, 100)

/* 2) 非法 bundle：组合校验失败必须回滚 manifest，并且不能提前写用户设置 */
const before = crypto.createHash('sha256').update(fs.readFileSync(path.join(PROFILE, 'package.json'))).digest('hex')
const sentinelPath = path.join(HOME, 'cyrene-theme.json')
fs.writeFileSync(sentinelPath, 'ORIGINAL-SENTINEL', 'utf8')
const brokenZip = makeZip('broken', {
  patch: '[]\n',
  bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-does-not-exist'],
  plugins: [],
  userSetting: { file: 'cyrene-theme.json', content: 'NEW-CONTENT-FROM-BACKUP' }
})
const brokenUpload = await call('/dsh-plugin-store/import/upload?name=broken.zip', { method: 'POST', body: brokenZip })
const brokenApply = await call('/dsh-plugin-store/import/apply', {
  method: 'POST',
  body: JSON.stringify({ id: brokenUpload.body.id })
})
assert.equal(brokenApply.status, 200)
assert.equal(brokenApply.body.ok, false)
assert.equal(brokenApply.body.rolledBack, true)
assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'ORIGINAL-SENTINEL', 'settings must not be written before validation passes')
const after = crypto.createHash('sha256').update(fs.readFileSync(path.join(PROFILE, 'package.json'))).digest('hex')
assert.equal(after, before, 'manifest rolled back')
assert.equal(fs.readFileSync(path.join(PROFILE, 'cordis.patch.yml'), 'utf8'), '[]\n')
fs.rmSync(sentinelPath, { force: true })

console.log(
  JSON.stringify(
    {
      ok: true,
      installed: applied.body.installed,
      bundles: applied.body.bundles,
      restoredSettings: applied.body.restoredSettings,
      rollback: { ok: brokenApply.body.ok, rolledBack: brokenApply.body.rolledBack },
      root: ROOT
    },
    null,
    2
  )
)
