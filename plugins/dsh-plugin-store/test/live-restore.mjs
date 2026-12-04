/**
 * 模拟「全新安装的 DSH 桌面客户端」执行备份恢复：
 *   1) 在临时 DSH_HOME 里造一个空白 desktop profile（只有默认 bundles）
 *   2) 用当前真实设备导出一份 backup zip
 *   3) 严格按 RESTORE.md / backup.json 的步骤恢复
 *   4) 校验依赖、bundles、配置、设置文件，并用 --dump-config 组合一次
 *
 * 全程不写真实 ~/.dsh（除了导出时读取真实 profile）。
 * 运行：node test/live-restore.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const REAL_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const REAL_PROFILE = path.join(REAL_HOME, 'profiles', 'desktop')
const REAL_MANIFEST = path.join(REAL_PROFILE, 'package.json')

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const realHashBefore = sha256(REAL_MANIFEST)

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-restore-sim-'))
const HOME = path.join(ROOT, '.dsh')
const PROFILE = path.join(HOME, 'profiles', 'desktop')
const WORK = path.join(ROOT, 'backup')
const EMPTY_NPMRC = path.join(ROOT, 'empty-npmrc')
fs.writeFileSync(EMPTY_NPMRC, '', 'utf8')
fs.mkdirSync(PROFILE, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const env = { ...process.env, DSH_HOME: HOME, NPM_CONFIG_USERCONFIG: EMPTY_NPMRC }

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 600000,
    ...options
  })
  return result
}

/* 直接调 DSH 自带的 Electron CLI，避免 cmd.exe 的引号/空格问题 */
const CLI = (() => {
  const entry = (process.env.PATH || '')
    .split(';')
    .filter(Boolean)
    .map((dir) => path.join(dir, 'dsh.cmd'))
    .find((file) => fs.existsSync(file))
  const installRoot = entry ? path.resolve(path.dirname(entry), '..', '..', '..', '..') : ''
  return {
    exe: path.join(installRoot, 'DeepSeek Harness.exe'),
    cli: path.join(installRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  }
})()

function dsh(args, label) {
  const result = run(CLI.exe, ['--expose-internals', CLI.cli, ...args], {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' }
  })
  if (result.status !== 0) {
    console.error(`\n[${label}] 失败 status=${result.status}`)
    console.error(String(result.stdout || '').slice(-2000))
    console.error(String(result.stderr || '').slice(-2000))
    const error = new Error(`${label} failed`)
    error.result = result
    throw error
  }
  return result
}

/* ── 1. 空白 desktop profile ────────────────────────────────────────────── */

const blankManifest = {
  name: 'dsh-profile-desktop',
  private: true,
  dependencies: {},
  dsh: {
    profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-experimental-auto-review']
    }
  }
}
fs.writeFileSync(path.join(PROFILE, 'package.json'), `${JSON.stringify(blankManifest, null, 2)}\n`, 'utf8')
fs.writeFileSync(
  path.join(PROFILE, 'pnpm-workspace.yaml'),
  ['packages:', '  - .', '', 'nodeLinker: hoisted', 'autoInstallPeers: false', ''].join('\n'),
  'utf8'
)
console.log('1) 空白 desktop profile:', PROFILE)

/* ── 2. 从真实设备导出备份 ──────────────────────────────────────────────── */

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

process.env.DSH_HOME = REAL_HOME
const { apply } = await import('../lib/index.js')
apply(ctx)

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

async function call(routePath, { method = 'GET', body } = {}) {
  const pathname = routePath.split('?')[0]
  const route = routes.find((item) => item.path === pathname)
  if (!route) throw new Error(`route ${pathname} missing`)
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

console.log('2) 导出当前设备备份…')
const exported = await call('/dsh-plugin-store/backup/export', {
  method: 'POST',
  body: JSON.stringify({ dir: ROOT, includeSecrets: false, includeLocal: true })
})
assert.equal(exported.body.ok, true, exported.body.error)
const zip = exported.body.path
console.log('   ', exported.body.file, `${(exported.body.size / 1024 / 1024).toFixed(1)} MB`)

/* ── 3. 解压 + 读取清单 ─────────────────────────────────────────────────── */

fs.mkdirSync(WORK, { recursive: true })
const untar = run('tar', ['-xf', zip, '-C', WORK])
assert.equal(untar.status, 0, `unzip failed: ${untar.stderr}`)
const doc = JSON.parse(fs.readFileSync(path.join(WORK, 'backup.json'), 'utf8'))
console.log('3) 解压完成，插件', doc.plugins.length, '配置', doc.settings.length)

/* ── 4. 按 RESTORE.md 安装插件 ──────────────────────────────────────────── */

const runtimeVersion = (() => {
  const result = run(CLI.exe, ['--expose-internals', CLI.cli, '--version'], { env })
  return String(result.stdout || '').trim() || 'unknown'
})()
console.log('   目标 DSH 版本:', runtimeVersion)

const skipped = []
const exempted = []
for (const [index, plugin] of doc.plugins.entries()) {
  const spec = plugin.archive ? path.join(WORK, ...plugin.archive.split('/')) : plugin.restore
  const label = `install ${index + 1}/${doc.plugins.length} ${plugin.name}`
  const started = Date.now()
  if (!plugin.archive) {
    console.log(`   ! ${plugin.name} 没有 archive，按 restore 规格安装：${spec}`)
  }
  try {
    dsh(['plugin', '--profile', 'desktop', 'add', spec], label)
  } catch (error) {
    const output = `${error.result?.stdout || ''}\n${error.result?.stderr || ''}`
    if (/incompatible with dsh/i.test(output)) {
      console.log(`   ! ${plugin.name} 版本不兼容，按工具提示授予精确版本豁免后重试`)
      dsh(
        ['plugin', '--profile', 'desktop', 'allow-version', `${plugin.name}@${plugin.version}`, '--dsh-version', runtimeVersion, '--accept-risk'],
        `allow-version ${plugin.name}`
      )
      exempted.push(plugin.name)
      dsh(['plugin', '--profile', 'desktop', 'add', spec], label)
    } else {
      skipped.push({ name: plugin.name, reason: String(output).slice(-300) })
      console.log(`   ! ${plugin.name} 安装失败，已跳过并修复 node_modules`)
      dsh(['plugin', '--profile', 'desktop', 'install'], `repair after ${plugin.name}`)
      continue
    }
  }
  console.log(`   ${plugin.name}@${plugin.version} -> ok (${Math.round((Date.now() - started) / 1000)}s)`)
}

/* ── 5. 恢复 cordis.patch.yml ───────────────────────────────────────────── */

fs.copyFileSync(path.join(WORK, 'profile', 'cordis.patch.yml'), path.join(PROFILE, 'cordis.patch.yml'))
const restoredManifest = JSON.parse(fs.readFileSync(path.join(PROFILE, 'package.json'), 'utf8'))
restoredManifest.dsh = restoredManifest.dsh || {}
restoredManifest.dsh.profile = restoredManifest.dsh.profile || {}
restoredManifest.dsh.profile.bundles = doc.profile.bundles
fs.writeFileSync(path.join(PROFILE, 'package.json'), `${JSON.stringify(restoredManifest, null, 2)}\n`, 'utf8')
console.log('5) 写入 cordis.patch.yml 与 profile.bundles')

/* ── 6. 恢复 settings/* ─────────────────────────────────────────────────── */

let restoredSettings = 0
for (const setting of doc.settings) {
  if (!setting.target) continue
  const source = path.join(WORK, ...setting.archive.split('/'))
  let target = setting.target
  if (target.startsWith('~/.dsh/')) target = path.join(HOME, target.slice('~/.dsh/'.length))
  else if (target.startsWith('<APPDATA>/')) target = path.join(ROOT, 'appdata', target.slice('<APPDATA>/'.length))
  else continue
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(source, target)
  restoredSettings += 1
}
console.log('6) 恢复设置文件', restoredSettings, '个')

/* ── 7. 校验 ───────────────────────────────────────────────────────────── */

const finalManifest = JSON.parse(fs.readFileSync(path.join(PROFILE, 'package.json'), 'utf8'))
const deps = finalManifest.dependencies || {}

assert.deepEqual([...finalManifest.dsh.profile.bundles], [...doc.profile.bundles], 'bundles 不一致')
for (const plugin of doc.plugins) {
  assert.ok(Object.hasOwn(deps, plugin.name), `缺少依赖 ${plugin.name}`)
  const installed = JSON.parse(fs.readFileSync(path.join(PROFILE, 'node_modules', ...plugin.name.split('/'), 'package.json'), 'utf8'))
  assert.equal(installed.version, plugin.version, `${plugin.name} 版本不一致`)
}
assert.equal(sha256(path.join(WORK, 'profile', 'cordis.patch.yml')), sha256(path.join(PROFILE, 'cordis.patch.yml')), 'cordis.patch.yml 不一致')
console.log('7) 依赖 / 版本 / bundles / cordis.patch.yml 校验通过')

/* ── 8. 组合检查：把恢复后的 profile 复制成可 dump 的普通 profile ─────── */

const CHECK = path.join(HOME, 'profiles', 'restorecheck')
fs.cpSync(PROFILE, CHECK, { recursive: true, filter: (src) => path.basename(src) !== 'node_modules' })
fs.symlinkSync(path.join(PROFILE, 'node_modules'), path.join(CHECK, 'node_modules'), 'junction')
const dump = dsh(['--profile', 'restorecheck', '--dump-config'], 'dump-config')
const dumped = String(dump.stdout || '')
for (const plugin of doc.plugins) {
  if (!plugin.bundle) continue
  assert.ok(dumped.includes(plugin.name), `dump-config 未包含 ${plugin.name}`)
}
console.log('8) --dump-config 组合通过，包含全部', doc.plugins.filter((p) => p.bundle).length, '个 bundle')

/* ── 9. 确认真实 profile 未被改动 ──────────────────────────────────────── */

process.env.DSH_HOME = REAL_HOME
assert.equal(sha256(REAL_MANIFEST), realHashBefore, '真实 profile 被修改了！')
console.log('9) 真实 profile 未改动（sha256 一致）')

console.log('\n恢复模拟成功：', JSON.stringify({
  root: ROOT,
  plugins: doc.plugins.length,
  exempted,
  skipped,
  settings: restoredSettings,
  bundles: finalManifest.dsh.profile.bundles.length,
  zipMB: Number((exported.body.size / 1024 / 1024).toFixed(1))
}, null, 2))
