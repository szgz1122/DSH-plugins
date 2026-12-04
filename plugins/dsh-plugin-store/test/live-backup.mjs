/**
 * 联网/真机冒烟：用真实 profile 导出一份备份到临时目录，检查 zip 内容与 backup.json。
 * 运行：node test/live-backup.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const routes = []
const webServer = {
  register(route) {
    routes.push(route)
    return () => {}
  },
  tapIndex() {
    return () => {}
  }
}
const ctx = {
  get: (name) => (name === 'webServer' ? webServer : name === 'connection' ? { requestRejection: () => undefined } : undefined),
  effect() {},
  logger: { info() {}, warn() {} }
}

const mod = await import('../lib/index.js')
mod.apply(ctx)

function makeRes() {
  const chunks = []
  return {
    statusCode: 200,
    body: '',
    writeHead(code) {
      this.statusCode = code
    },
    end(chunk) {
      if (chunk !== undefined) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      if (chunk !== undefined) chunks.push(chunk)
    }
  }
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
    destroy() {}
  }
  if (body !== undefined) {
    queueMicrotask(() => {
      for (const callback of handlers.get('data') || []) callback(Buffer.from(body))
      for (const callback of handlers.get('end') || []) callback()
    })
  }
  return req
}

async function call(routePath, options = {}) {
  const pathname = routePath.split('?')[0]
  const route = routes.find((item) => item.path === pathname)
  if (!route) throw new Error(`route ${pathname} missing`)
  const res = makeRes()
  await route.handler(makeReq(routePath, options.method || 'GET', options.body), res)
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') }
}

const plan = await call('/dsh-plugin-store/backup/plan')
console.log('plan status:', plan.status); console.log('plan:', JSON.stringify(plan.body).slice(0, 800))

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-live-backup-'))
const started = Date.now()
const exported = await call('/dsh-plugin-store/backup/export', {
  method: 'POST',
  body: JSON.stringify({ dir: outDir, includeSecrets: false, includeLocal: true })
})
console.log('export:', exported.status, JSON.stringify({ ...exported.body, warnings: exported.body.warnings }), `${Date.now() - started}ms`)
if (!exported.body.ok) process.exit(1)

const zip = exported.body.path
const listing = spawnSync('tar', ['-tf', zip], { encoding: 'utf8' })
const entries = listing.stdout.split(/\r?\n/).filter(Boolean)
console.log('zip entries:', entries.length)
for (const entry of entries.slice(0, 40)) console.log('  ', entry)

const manifestText = spawnSync('tar', ['-xOf', zip, 'backup.json'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).stdout
const manifest = JSON.parse(manifestText)
console.log('\nmanifest:', {
  format: manifest.format,
  profile: manifest.profile.name,
  dsh: manifest.source.dshVersion,
  plugins: manifest.plugins.length,
  settings: manifest.settings.length,
  bundles: manifest.profile.bundles
})
for (const plugin of manifest.plugins) {
  console.log(` - ${plugin.name}@${plugin.version} [${plugin.kind}] enabled=${plugin.enabled} archive=${plugin.archive || '-'} ${plugin.note ? 'note=' + plugin.note : ''}`)
}
console.log('\nsettings:')
for (const setting of manifest.settings) console.log(` - ${setting.archive} -> ${setting.target}`)
console.log('\nRESTORE.md head:')
console.log(spawnSync('tar', ['-xOf', zip, 'RESTORE.md'], { encoding: 'utf8' }).stdout.split(/\r?\n/).slice(0, 12).join('\n'))

fs.rmSync(outDir, { recursive: true, force: true })

