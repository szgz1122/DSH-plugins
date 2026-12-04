/**
 * Host 半侧冒烟测试：不联网、不装东西，只验证路由注册、搜索解析、仓库校验、
 * 参数拒绝、中文词库补全与设置读写。
 * 运行：node test/smoke-host.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-store-test-'))
process.env.DSH_HOME = HOME
process.env.APPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-store-appdata-'))

const routes = []
const disposers = []

const webServer = {
  register(route) {
    routes.push(route)
    return () => {
      const index = routes.indexOf(route)
      if (index >= 0) routes.splice(index, 1)
    }
  },
  tapIndex() {
    return () => {}
  }
}

const connection = {
  requestRejection() {
    return undefined
  }
}

const ctx = {
  get(name) {
    if (name === 'webServer') return webServer
    if (name === 'connection') return connection
    return undefined
  },
  effect(fn) {
    disposers.push(fn())
  },
  logger: { info() {}, warn() {} }
}

/* ── fetch 打桩 ─────────────────────────────────────────────────────────── */

const json = (value, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  })

globalThis.fetch = async (url) => {
  const target = String(url)

  if (target.includes('awesome-dsh-plugin.com/plugins.json')) {
    return json({
      name: 'awesome-dsh-plugin',
      count: 1,
      plugins: [
        {
          name: 'dsh-plugin-a',
          owner: 'owner',
          url: 'https://github.com/owner/plugin-a',
          npm: 'dsh-plugin-a',
          description: { en: 'A demo DSH plugin', zh: '一个演示用的 DSH 插件' }
        }
      ]
    })
  }

  if (target.includes('/search/repositories')) {
    return json(
      {
        total_count: 2,
        incomplete_results: false,
        items: [
          {
            id: 1,
            full_name: 'owner/plugin-a',
            name: 'plugin-a',
            owner: { login: 'owner' },
            html_url: 'https://github.com/owner/plugin-a',
            description: 'A demo DSH plugin',
            stargazers_count: 123,
            forks_count: 4,
            language: 'JavaScript',
            topics: ['dsh-plugin'],
            updated_at: '2026-10-18T00:00:00Z',
            pushed_at: '2026-10-18T00:00:00Z',
            archived: false,
            license: { spdx_id: 'MIT' },
            default_branch: 'main'
          },
          {
            id: 2,
            full_name: 'owner/not-a-plugin',
            name: 'not-a-plugin',
            owner: { login: 'owner' },
            html_url: 'https://github.com/owner/not-a-plugin',
            description: 'Something else',
            stargazers_count: 9,
            forks_count: 0,
            language: 'Rust',
            topics: [],
            updated_at: '2026-10-17T00:00:00Z',
            pushed_at: '2026-10-17T00:00:00Z',
            archived: false,
            license: null,
            default_branch: 'main'
          }
        ]
      },
      200,
      { 'x-ratelimit-remaining': '9', 'x-ratelimit-limit': '10', 'x-ratelimit-reset': '1760000000' }
    )
  }

  if (target.includes('/contents/package.json')) {
    if (target.includes('owner/plugin-a')) {
      const manifest = JSON.stringify({
        name: 'dsh-plugin-a',
        version: '1.2.3',
        description: 'A demo DSH plugin',
        keywords: ['dsh'],
        dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } }
      })
      return json({ type: 'file', encoding: 'base64', content: Buffer.from(manifest, 'utf8').toString('base64') })
    }
    return new Response('{"message":"Not Found"}', { status: 404 })
  }

  if (target.includes('raw.githubusercontent.com') || target.includes('cdn.jsdelivr.net')) {
    if (target.includes('owner/plugin-a')) {
      return json({
        name: 'dsh-plugin-a',
        version: '1.2.3',
        description: 'A demo DSH plugin',
        keywords: ['dsh'],
        dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } }
      })
    }
    return new Response('not found', { status: 404 })
  }

  if (target.includes('/releases/latest')) {
    return new Response('{"message":"Not Found"}', { status: 404 })
  }

  return new Response('unexpected', { status: 500 })
}

/* ── 加载插件并挂载 ─────────────────────────────────────────────────────── */

const mod = await import('../lib/index.js')
assert.equal(mod.name, 'dsh-plugin-store')
assert.ok(Array.isArray(mod.inject) && mod.inject.includes('webServer'))

mod.apply(ctx)

const paths = routes.map((route) => route.path).sort()
assert.deepEqual(paths, [
  '/dsh-plugin-store/backup/export',
  '/dsh-plugin-store/backup/file',
  '/dsh-plugin-store/backup/plan',
  '/dsh-plugin-store/backup/progress',
  '/dsh-plugin-store/cancel',
  '/dsh-plugin-store/catalog-status',
  '/dsh-plugin-store/config',
  '/dsh-plugin-store/demo/video',
  '/dsh-plugin-store/health',
  '/dsh-plugin-store/import/apply',
  '/dsh-plugin-store/import/progress',
  '/dsh-plugin-store/import/upload',
  '/dsh-plugin-store/install',
  '/dsh-plugin-store/install-state',
  '/dsh-plugin-store/installed',
  '/dsh-plugin-store/manager/list',
  '/dsh-plugin-store/manager/toggle',
  '/dsh-plugin-store/market/index.json',
  '/dsh-plugin-store/market/register',
  '/dsh-plugin-store/ping',
  '/dsh-plugin-store/resolve',
  '/dsh-plugin-store/search',
  '/dsh-plugin-store/translate'
])

/* ── 请求工具 ───────────────────────────────────────────────────────────── */

function makeRes() {
  const res = {
    statusCode: 200,
    headers: null,
    body: '',
    headersSent: false,
    writeHead(code, headers) {
      this.statusCode = code
      this.headers = headers || null
      this.headersSent = true
    },
    end(chunk) {
      if (chunk !== undefined) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      this.ended = true
    }
  }
  return res
}

function makeReq(url, method = 'GET', body) {
  const handlers = new Map()
  const req = {
    url,
    method,
    on(event, callback) {
      const list = handlers.get(event) || []
      list.push(callback)
      handlers.set(event, list)
      return req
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
      const data = handlers.get('data') || []
      const end = handlers.get('end') || []
      for (const callback of data) callback(Buffer.from(body))
      for (const callback of end) callback()
    })
  }
  return req
}

async function call(routePath, { method = 'GET', body } = {}) {
  const pathname = routePath.split('?')[0]
  const route = routes.find((item) => item.path === pathname)
  assert.ok(route, `route ${pathname} registered`)
  const res = makeRes()
  await route.handler(makeReq(routePath, method, body), res)
  const parsed = res.body ? JSON.parse(res.body) : null
  return { status: res.statusCode, body: parsed, headers: res.headers }
}

/* ── 健康检查 ───────────────────────────────────────────────────────────── */

const health = await call('/dsh-plugin-store/health')
assert.equal(health.status, 200)
assert.equal(health.body.ok, true)
assert.equal(health.body.name, 'dsh-plugin-store')
assert.equal(health.body.version, '0.4.2')
// 词库在后台加载，健康检查只要求字段存在
assert.ok(health.body.catalog && typeof health.body.catalog.state === 'string')

/* ── 心跳写入与回读 ─────────────────────────────────────────────────────── */

const ping = await call('/dsh-plugin-store/ping', {
  method: 'POST',
  body: JSON.stringify({ href: 'http://127.0.0.1:1/', version: '0.1.0', titlebar: true, button: true })
})
assert.equal(ping.status, 200)
const healthAgain = await call('/dsh-plugin-store/health')
assert.equal(healthAgain.body.ping.button, true)
assert.equal(healthAgain.body.ping.titlebar, true)

/* ── 搜索 + package.json 校验 + 中文词库补全 ───────────────────────────── */

const search = await call('/dsh-plugin-store/search?q=&mode=dsh&sort=stars&page=1')
assert.equal(search.status, 200)
assert.equal(search.body.ok, true)
assert.equal(search.body.items.length, 2)
assert.equal(search.body.items[0].pkg, null)
assert.equal(search.body.items[0].isPlugin, null)
assert.equal(search.body.items[0].likelyPlugin, true)
assert.equal(search.body.items[1].likelyPlugin, false)
assert.equal(search.body.items[0].zh, '一个演示用的 DSH 插件')
assert.equal(search.body.items[0].inCatalog, true)
assert.equal(search.body.items[1].zh, undefined)
assert.equal(search.body.rate.remaining, 9)
assert.ok(search.body.query.includes('dsh-plugin'))
assert.equal(search.body.catalog.state, 'ready')
assert.equal(search.body.catalog.count, 1)

/* ── 词库按仓库补中文 ───────────────────────────────────────────────────── */

const translated = await call('/dsh-plugin-store/translate?repos=owner/plugin-a,owner/other')
assert.equal(translated.status, 200)
assert.equal(translated.body.items['owner/plugin-a'].zh, '一个演示用的 DSH 插件')
assert.equal(translated.body.items['owner/other'], undefined)

const catalogStatus = await call('/dsh-plugin-store/catalog-status')
assert.equal(catalogStatus.body.catalog.state, 'ready')

/* ── 解析安装参数（无 Release → git） ───────────────────────────────────── */

const resolve = await call('/dsh-plugin-store/resolve?repo=owner/plugin-a')
assert.equal(resolve.status, 200)
assert.equal(resolve.body.ok, true)
assert.equal(resolve.body.kind, 'git')
assert.equal(resolve.body.spec, 'github:owner/plugin-a')
assert.equal(resolve.body.packageName, 'dsh-plugin-a')

const resolveBad = await call('/dsh-plugin-store/resolve?repo=owner/not-a-plugin')
assert.equal(resolveBad.body.ok, false)
assert.equal(resolveBad.body.code, 'unreadable')

/* ── 安装参数校验：不合法 spec / 仓库与 spec 不匹配 ─────────────────────── */

const badSpec = await call('/dsh-plugin-store/install', {
  method: 'POST',
  body: JSON.stringify({ repo: 'owner/plugin-a', spec: 'rm -rf /' })
})
assert.equal(badSpec.status, 400)

const mismatch = await call('/dsh-plugin-store/install', {
  method: 'POST',
  body: JSON.stringify({ repo: 'owner/plugin-a', spec: 'github:other/repo' })
})
assert.equal(mismatch.status, 400)

const missing = await call('/dsh-plugin-store/install-state?id=does-not-exist')
assert.equal(missing.status, 404)

/* ── 已安装列表读的是当前 profile 的 package.json ────────────────────────── */

const installed = await call('/dsh-plugin-store/installed')
assert.equal(installed.status, 200)
assert.equal(installed.body.profile, 'desktop')
assert.ok(Array.isArray(installed.body.items))
assert.equal(installed.body.items.length, 0, 'temp DSH_HOME has an empty profile')

/* ── 设置读写（Token 只回显掩码） ───────────────────────────────────────── */

const saved = await call('/dsh-plugin-store/config', {
  method: 'POST',
  body: JSON.stringify({ githubToken: 'ghp_1234567890abcdef' })
})
assert.equal(saved.body.config.tokenSet, true)
assert.notEqual(saved.body.config.githubToken, 'ghp_1234567890abcdef')

const cleared = await call('/dsh-plugin-store/config', {
  method: 'POST',
  body: JSON.stringify({ githubToken: '' })
})
assert.equal(cleared.body.config.tokenSet, false)

/* ── 词库落盘 ───────────────────────────────────────────────────────────── */

assert.ok(fs.existsSync(path.join(HOME, 'plugin-store', 'catalog.json')), 'catalog cache written')

/* ── 插件管理：没有 pluginManager 时如实报告不可用 ─────────────────────── */

const managerList = await call('/dsh-plugin-store/manager/list')
assert.equal(managerList.status, 200)
assert.equal(managerList.body.available, false)
assert.deepEqual(managerList.body.items, [])

const managerToggle = await call('/dsh-plugin-store/manager/toggle', {
  method: 'POST',
  body: JSON.stringify({ name: 'dsh-startup-screen', enabled: false })
})
assert.equal(managerToggle.status, 503)

/* ── 备份：计划 + 单文件导出 + 目录校验 ─────────────────────────────────── */

const plan = await call('/dsh-plugin-store/backup/plan')
assert.equal(plan.status, 200)
assert.equal(plan.body.ok, true)
assert.equal(plan.body.plan.profile, 'desktop')
assert.equal(plan.body.plan.plugins, 0)
assert.equal(typeof plan.body.plan.estimateBytes, 'number')

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-backup-out-'))
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-backup-bundle-'))
fs.writeFileSync(path.join(HOME, '.credentials.yaml'), 'token: should-never-appear\n', 'utf8')
fs.writeFileSync(
  path.join(HOME, 'dsh-secrets-test.json'),
  JSON.stringify({ apiKey: 'sk-abcdefghijklmnopqrstuvwxyz', token: 'ghp_abcdefghijklmnopqrstuvwxyz', keep: 'yes' }),
  'utf8'
)

/* 普通备份（勾选凭据）：保持旧行为，凭据进入备份，其他 JSON 原样 */
const normalExport = await call('/dsh-plugin-store/backup/export', {
  method: 'POST',
  body: JSON.stringify({ dir: outDir, mode: 'normal', includeSecrets: true, includeLocal: true })
})
assert.equal(normalExport.status, 200)
assert.equal(normalExport.body.ok, true)
assert.ok(normalExport.body.file.endsWith('.zip'))
assert.ok(fs.existsSync(normalExport.body.path))
assert.ok(normalExport.body.size > 0)

const { spawnSync } = await import('node:child_process')
const normalListing = spawnSync('tar', ['-tf', normalExport.body.path], { encoding: 'utf8' })
assert.equal(normalListing.status, 0)
assert.ok(normalListing.stdout.includes('backup.json'), 'zip contains backup.json')
assert.ok(normalListing.stdout.includes('RESTORE.md'), 'zip contains RESTORE.md')
assert.ok(normalListing.stdout.includes('.credentials.yaml'), 'normal mode with credentials keeps .credentials.yaml')

const normalExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-backup-normal-'))
assert.equal(spawnSync('tar', ['-xf', normalExport.body.path, '-C', normalExtract], { encoding: 'utf8' }).status, 0)
const normalDoc = JSON.parse(fs.readFileSync(path.join(normalExtract, 'backup.json'), 'utf8'))
assert.equal(normalDoc.options.mode, 'normal')
assert.equal(normalDoc.options.includeSecrets, true)
const normalSecrets = JSON.parse(fs.readFileSync(path.join(normalExtract, 'settings', 'dsh-secrets-test.json'), 'utf8'))
assert.equal(normalSecrets.apiKey, 'sk-abcdefghijklmnopqrstuvwxyz', 'normal mode keeps settings untouched')
assert.equal(normalSecrets.keep, 'yes')
fs.rmSync(normalExtract, { recursive: true, force: true })

/* 整合包模式：绝不包含凭据 / API Key，强制打包本地插件源码 */
const bundleExport = await call('/dsh-plugin-store/backup/export', {
  method: 'POST',
  body: JSON.stringify({ dir: bundleDir, mode: 'bundle', includeSecrets: true, includeLocal: false })
})
assert.equal(bundleExport.status, 200)
assert.equal(bundleExport.body.ok, true)
const bundleListing = spawnSync('tar', ['-tf', bundleExport.body.path], { encoding: 'utf8' })
assert.equal(bundleListing.status, 0)
assert.ok(!bundleListing.stdout.includes('.credentials.yaml'), 'bundle mode never packs credentials')

const bundleExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-backup-bundle-'))
assert.equal(spawnSync('tar', ['-xf', bundleExport.body.path, '-C', bundleExtract], { encoding: 'utf8' }).status, 0)
const bundleDoc = JSON.parse(fs.readFileSync(path.join(bundleExtract, 'backup.json'), 'utf8'))
assert.equal(bundleDoc.options.mode, 'bundle')
assert.equal(bundleDoc.options.includeSecrets, false)
assert.equal(bundleDoc.options.includeLocalPlugins, true)
const bundleSetting = bundleDoc.settings.find((item) => item.archive === 'settings/dsh-secrets-test.json')
assert.ok(bundleSetting, 'settings entry is still backed up in bundle mode')
assert.ok(Array.isArray(bundleSetting.redacted) && bundleSetting.redacted.length > 0, 'sensitive fields are recorded as redacted')
const bundleSecrets = JSON.parse(fs.readFileSync(path.join(bundleExtract, 'settings', 'dsh-secrets-test.json'), 'utf8'))
assert.equal(bundleSecrets.apiKey, '')
assert.equal(bundleSecrets.token, '')
assert.equal(bundleSecrets.keep, 'yes', 'non-sensitive settings stay untouched')
assert.ok(!fs.existsSync(path.join(bundleExtract, 'settings', '.credentials.yaml')))
fs.rmSync(bundleExtract, { recursive: true, force: true })

const progress = await call('/dsh-plugin-store/backup/progress')
assert.equal(progress.status, 200)
assert.equal(progress.body.ok, true)
assert.equal(progress.body.progress.percent, 100)
assert.equal(progress.body.progress.stage, 'done')
assert.equal(progress.body.progress.active, false)

const badDir = await call('/dsh-plugin-store/backup/export', {
  method: 'POST',
  body: JSON.stringify({ dir: path.join(outDir, 'does-not-exist'), includeLocal: true })
})
assert.equal(badDir.status, 400)

fs.rmSync(outDir, { recursive: true, force: true })
fs.rmSync(bundleDir, { recursive: true, force: true })

/* ── 导入：上传并预览 backup.json ──────────────────────────────────────── */

const importSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-import-src-'))
fs.writeFileSync(
  path.join(importSrc, 'backup.json'),
  JSON.stringify(
    {
      format: 'dsh-client-backup',
      formatVersion: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      source: { dshVersion: '0.0.0', hostname: 'test' },
      profile: { name: 'desktop', bundles: ['@deepseek-ai/dsh-base'], dependencies: {} },
      plugins: [],
      settings: [],
      warnings: []
    },
    null,
    2
  ),
  'utf8'
)
const importZip = path.join(importSrc, 'backup.zip')
assert.equal(spawnSync('tar', ['-a', '-c', '-f', importZip, '-C', importSrc, 'backup.json']).status, 0)
const uploaded = await call('/dsh-plugin-store/import/upload?name=test.zip', {
  method: 'POST',
  body: fs.readFileSync(importZip)
})
assert.equal(uploaded.status, 200)
assert.equal(uploaded.body.ok, true)
assert.equal(uploaded.body.preview.plugins, 0)
assert.equal(uploaded.body.preview.settings, 0)
assert.equal(uploaded.body.preview.profile, 'desktop')
fs.rmSync(importSrc, { recursive: true, force: true })

/* ── 释放 ───────────────────────────────────────────────────────────────── */

assert.equal(routes.length, 23)
for (const dispose of disposers) dispose()
assert.equal(routes.length, 0)

console.log('smoke-host: ok (23 routes, search/verify/resolve/install guards/config/ping/catalog/manager/backup/import/progress/market/demo)')




