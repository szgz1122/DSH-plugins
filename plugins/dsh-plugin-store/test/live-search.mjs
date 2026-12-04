/**
 * 联网冒烟：用真实 GitHub API 跑一遍 Host 半侧的搜索/校验/解析。
 * 只在需要排查网络问题时手动跑：node test/live-search.mjs [关键词]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-store-live-'))
process.env.DSH_HOME = HOME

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
  return {
    statusCode: 200,
    body: '',
    headersSent: false,
    writeHead(code) {
      this.statusCode = code
      this.headersSent = true
    },
    end(chunk) {
      if (chunk !== undefined) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    }
  }
}

function makeReq(url) {
  return { url, method: 'GET', on() {}, destroy() {} }
}

async function call(routePath) {
  const pathname = routePath.split('?')[0]
  const route = routes.find((item) => item.path === pathname)
  if (!route) throw new Error(`route ${pathname} not registered`)
  const res = makeRes()
  await route.handler(makeReq(routePath), res)
  return JSON.parse(res.body)
}

const q = process.argv[2] || ''
console.log('search:', q || '(默认 dsh-plugin in:name)')
const search = await call(`/dsh-plugin-store/search?q=${encodeURIComponent(q)}&mode=dsh&sort=stars&page=1`)
if (!search.ok) {
  console.error('search failed:', search.error)
  process.exit(1)
}
console.log(`query=${search.query} total=${search.total} rate=${JSON.stringify(search.rate)}`)
for (const item of search.items.slice(0, 10)) {
  console.log(` - ${item.fullName} ★${item.stars} likely=${item.likelyPlugin} zh=${(item.zh||'').slice(0,28)}`)
}

const plugin = search.items.find((item) => item.likelyPlugin) || search.items[0]
if (!plugin) {
  console.log('empty search result')
  process.exit(0)
}

console.log('\nresolve:', plugin.fullName)
const resolved = await call(`/dsh-plugin-store/resolve?repo=${encodeURIComponent(plugin.fullName)}`)
console.log(JSON.stringify(resolved, null, 2).slice(0, 1500))

