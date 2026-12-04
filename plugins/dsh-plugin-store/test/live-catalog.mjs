/**
 * 联网检查中文词库：真实拉取 awesome-dsh-plugin 目录，打印加载耗时、条目数和缓存大小。
 * 运行：node test/live-catalog.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-catalog-'))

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

const route = routes.find((item) => item.path.endsWith('/catalog-status'))
async function status() {
  const res = {
    code: 200,
    body: '',
    writeHead(code) {
      this.code = code
    },
    end(chunk) {
      if (chunk) this.body += chunk.toString()
    }
  }
  await route.handler({ url: '/dsh-plugin-store/catalog-status', method: 'GET', on() {}, destroy() {} }, res)
  return JSON.parse(res.body)
}

const start = Date.now()
for (let i = 0; i < 30; i += 1) {
  const answer = await status()
  console.log(`${Date.now() - start}ms`, JSON.stringify(answer.catalog))
  if (answer.catalog.state !== 'loading' && answer.catalog.state !== 'idle') break
  await new Promise((resolve) => setTimeout(resolve, 1500))
}

const cache = path.join(process.env.DSH_HOME, 'plugin-store', 'catalog.json')
console.log('cache:', fs.existsSync(cache) ? `${(fs.statSync(cache).size / 1024 / 1024).toFixed(2)} MB` : 'missing')

const translateRoute = routes.find((item) => item.path.endsWith('/translate'))
const res = {
  code: 200,
  body: '',
  writeHead(code) {
    this.code = code
  },
  end(chunk) {
    if (chunk) this.body += chunk.toString()
  }
}
await translateRoute.handler(
  { url: '/dsh-plugin-store/translate?repos=dshplugin/dsh-plugin-hub,dsh-market/dsh-market', method: 'GET', on() {}, destroy() {} },
  res
)
const payload = JSON.parse(res.body)
for (const [repo, hit] of Object.entries(payload.items)) {
  console.log(repo, '->', (hit.zh || '').slice(0, 60))
}
