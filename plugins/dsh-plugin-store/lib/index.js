/* ============================================================================
 * dsh-plugin-store — Host 半侧
 * ----------------------------------------------------------------------------
 * 给浏览器半侧的插件商店提供数据与动作：
 *
 *   1) GET  /dsh-plugin-store/health          进程/插件健康信息（公开，无信任栅栏）
 *   2) GET  /dsh-plugin-store/search          GitHub 仓库搜索 + package.json 校验
 *   3) GET  /dsh-plugin-store/resolve         解析某个仓库该用什么 spec 安装
 *   4) GET  /dsh-plugin-store/installed       当前 profile 已装的插件
 *   5) GET  /dsh-plugin-store/config          读取设置（GitHub Token 等，Token 只回显掩码）
 *   6) POST /dsh-plugin-store/config          保存设置
 *   7) POST /dsh-plugin-store/install         启动一次安装（文件落盘的任务）
 *   8) GET  /dsh-plugin-store/install-state   读取任务状态与日志尾巴
 *   9) POST /dsh-plugin-store/cancel          取消任务
 *  10) POST /dsh-plugin-store/ping            浏览器半侧的心跳（用于确认客户端已加载）
 *
 * 安装走 DSH 自带的命令行（app.asar 里的 dsh-desktop-host/cli.js），与
 * `dsh plugin --profile <p> add <spec>` 完全一致；任务状态写进
 * ~/.dsh/plugin-store/jobs/，所以即使插件自身被 HMR 重载，进度也不会丢。
 * ========================================================================== */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { announceMarketSource } from './market.js'

const NS = 'dsh-plugin-store'
const BASE = '/dsh-plugin-store'
const VERSION = '0.4.2'
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEMO_FILE = path.join(PACKAGE_ROOT, 'assets', 'demo.mp4')
const MARKET_FILE = path.join(PACKAGE_ROOT, 'market', 'index.json')
const marketState = { status: 'idle', url: null, error: null, at: null }
const STARTED_AT = nowIso()

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const STATE_DIR = path.join(DSH_HOME, 'plugin-store')
const JOBS_DIR = path.join(STATE_DIR, 'jobs')
const CONFIG_FILE = path.join(DSH_HOME, 'dsh-plugin-store.json')
const PING_FILE = path.join(STATE_DIR, 'ping.json')

const GH_API = 'https://api.github.com'
const GH_RAW = 'https://raw.githubusercontent.com'
const UA = `dsh-plugin-store/${VERSION}`
const SEARCH_PER_PAGE = 30

const CATALOG_URL = 'https://awesome-dsh-plugin.com/plugins.json'
const CATALOG_FILE = path.join(STATE_DIR, 'catalog.json')
const CATALOG_TTL = 24 * 60 * 60 * 1000

const DEFAULT_CONFIG = {
  githubToken: '',
  sort: 'stars',
  mode: 'dsh'
}

/* ── 小工具 ─────────────────────────────────────────────────────────────── */

function nowIso() {
  return new Date().toISOString()
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      out[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}

function readConfig() {
  const raw = readJson(CONFIG_FILE, {})
  return {
    ...DEFAULT_CONFIG,
    ...(raw && typeof raw === 'object' ? raw : {}),
    githubToken: typeof raw?.githubToken === 'string' ? raw.githubToken : ''
  }
}

function writeConfig(patch) {
  const current = readConfig()
  const next = { ...current, ...(patch && typeof patch === 'object' ? patch : {}) }
  if (typeof next.githubToken !== 'string') next.githubToken = current.githubToken
  if (next.githubToken.length > 512) next.githubToken = next.githubToken.slice(0, 512)
  writeJsonAtomic(CONFIG_FILE, next)
  return next
}

function maskToken(token) {
  if (!token) return ''
  if (token.length <= 8) return '••••'
  return `${token.slice(0, 4)}••••${token.slice(-4)}`
}

/* ── 中文词库（awesome-dsh-plugin 社区目录） ─────────────────────────────── */

let catalogMap = null
let catalogPromise = null
const catalogMeta = {
  state: 'idle',
  count: 0,
  fetchedAt: null,
  error: null,
  source: CATALOG_URL
}

function normalizeRepoKey(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  const match = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i.exec(text)
  if (match) return `${match[1]}/${match[2]}`.toLowerCase()
  // "owner/name" 形式
  const plain = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(text)
  if (plain) return `${plain[1]}/${plain[2]}`.toLowerCase()
  return ''
}

function buildCatalogMap(entries) {
  const map = new Map()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const key =
      normalizeRepoKey(entry.url) ||
      normalizeRepoKey(entry.repository?.url) ||
      (entry.owner && entry.name ? normalizeRepoKey(`${entry.owner}/${entry.name}`) : '')
    if (!key) continue
    const description = entry.description
    const zh = typeof description === 'string' ? description : description?.zh || null
    const en = typeof description === 'string' ? null : description?.en || null
    map.set(key, {
      zh: typeof zh === 'string' ? zh : null,
      en: typeof en === 'string' ? en : null,
      npm: typeof entry.npm === 'string' ? entry.npm : null,
      version: typeof entry.version === 'string' ? entry.version : null,
      category: typeof entry.category === 'string' ? entry.category : null,
      stars: Number.isFinite(entry.stars) ? entry.stars : null
    })
  }
  return map
}

function loadCatalogFromDisk() {
  if (catalogMap) return
  const raw = readJson(CATALOG_FILE, null)
  if (!raw || !raw.fetchedAt || !raw.entries || typeof raw.entries !== 'object') return
  const map = new Map(Object.entries(raw.entries))
  if (!map.size) return
  catalogMap = map
  catalogMeta.state = 'ready'
  catalogMeta.count = map.size
  catalogMeta.fetchedAt = raw.fetchedAt
}

function ensureCatalog(force = false) {
  if (!catalogMap) loadCatalogFromDisk()
  const age = catalogMeta.fetchedAt ? Date.now() - Date.parse(catalogMeta.fetchedAt) : Infinity
  if (!force && catalogMap && age < CATALOG_TTL) return Promise.resolve(catalogMap)
  if (catalogPromise) return catalogPromise

  catalogMeta.state = 'loading'
  catalogPromise = (async () => {
    try {
      const res = await fetch(CATALOG_URL, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(60000)
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = await res.json()
      const entries = Array.isArray(json?.plugins) ? json.plugins : []
      const map = buildCatalogMap(entries)
      if (!map.size) throw new Error('empty catalog')
      catalogMap = map
      catalogMeta.state = 'ready'
      catalogMeta.count = map.size
      catalogMeta.fetchedAt = nowIso()
      catalogMeta.error = null
      writeJsonAtomic(CATALOG_FILE, {
        fetchedAt: catalogMeta.fetchedAt,
        source: CATALOG_URL,
        count: map.size,
        entries: Object.fromEntries(map)
      })
      return map
    } catch (error) {
      catalogMeta.state = catalogMap ? 'ready' : 'error'
      catalogMeta.error = String(error?.message || error)
      return catalogMap
    } finally {
      catalogPromise = null
    }
  })()
  return catalogPromise
}

function catalogLookup(fullName) {
  if (!catalogMap) return null
  return catalogMap.get(String(fullName || '').toLowerCase()) || null
}

function catalogPayload() {
  return {
    state: catalogMeta.state,
    count: catalogMeta.count,
    fetchedAt: catalogMeta.fetchedAt,
    error: catalogMeta.error,
    source: catalogMeta.source
  }
}

/* ── GitHub ─────────────────────────────────────────────────────────────── */

function ghHeaders() {
  const cfg = readConfig()
  const headers = {
    'User-Agent': UA,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  }
  if (cfg.githubToken) headers.Authorization = `Bearer ${cfg.githubToken}`
  return headers
}

function rateFrom(headers) {
  if (!headers) return null
  const remaining = Number(headers.get('x-ratelimit-remaining'))
  const limit = Number(headers.get('x-ratelimit-limit'))
  const reset = Number(headers.get('x-ratelimit-reset'))
  if (!Number.isFinite(remaining) || !Number.isFinite(limit)) return null
  return {
    remaining,
    limit,
    reset: Number.isFinite(reset) ? new Date(reset * 1000).toISOString() : null,
    authenticated: Boolean(readConfig().githubToken)
  }
}

async function github(pathname, { timeoutMs = 15000 } = {}) {
  const res = await fetch(`${GH_API}${pathname}`, {
    headers: ghHeaders(),
    signal: AbortSignal.timeout(timeoutMs)
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { status: res.status, ok: res.ok, json, text, rate: rateFrom(res.headers) }
}

function buildQuery(text, mode) {
  const q = String(text || '').trim()
  if (mode === 'all') return q || 'deepseek harness'
  if (!q) return 'dsh-plugin in:name'
  return `${q} dsh-plugin in:name,description,readme`
}

function sortParam(sort) {
  if (sort === 'updated') return { sort: 'updated', order: 'desc' }
  if (sort === 'forks') return { sort: 'forks', order: 'desc' }
  return { sort: 'stars', order: 'desc' }
}

/* package.json 校验结果缓存：key 含 pushed_at，仓库更新后自动重查 */
const verifyCache = new Map()

function cachedVerify(key) {
  const hit = verifyCache.get(key)
  if (!hit) return undefined
  if (Date.now() - hit.at > 10 * 60 * 1000) {
    verifyCache.delete(key)
    return undefined
  }
  return hit.value
}

async function fetchRawPackage(fullName, branch) {
  const ref = branch || 'HEAD'
  const candidates = [
    `https://cdn.jsdelivr.net/gh/${fullName}@${ref}/package.json`,
    `${GH_RAW}/${fullName}/${ref}/package.json`,
    `${GH_RAW}/${fullName}/HEAD/package.json`
  ]
  for (const url of candidates) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(9000) })
      if (!res.ok) continue
      const text = await res.text()
      if (text.length > 1024 * 1024) continue
      const pkg = JSON.parse(text)
      if (!pkg || typeof pkg !== 'object') continue
      return normalizePackage(pkg)
    } catch {
      /* 换下一个候选 */
    }
  }
  return null
}

function normalizePackage(pkg) {
  return {
    name: typeof pkg.name === 'string' ? pkg.name : null,
    version: typeof pkg.version === 'string' ? pkg.version : null,
    description: typeof pkg.description === 'string' ? pkg.description : null,
    hasBundle: Boolean(pkg.dsh && pkg.dsh.bundle),
    hasClient: Boolean(pkg.dsh && pkg.dsh.client),
    enginesDsh: typeof pkg.engines?.dsh === 'string' ? pkg.engines.dsh : null,
    keywords: Array.isArray(pkg.keywords) ? pkg.keywords.slice(0, 8) : []
  }
}

/**
 * 读仓库根目录的 package.json。首选 GitHub Contents API（本机网络里最稳），
 * 失败再退 cdn.jsdelivr.net / raw.githubusercontent.com。
 */
async function fetchContentsPackage(fullName, branch) {
  const ref = branch ? `?ref=${encodeURIComponent(branch)}` : ''
  const answer = await github(`/repos/${fullName}/contents/package.json${ref}`, { timeoutMs: 12000 })
  if (!answer.ok || !answer.json || answer.json.type !== 'file' || typeof answer.json.content !== 'string') {
    return { pkg: null, rate: answer.rate, status: answer.status }
  }
  try {
    const encoding = answer.json.encoding === 'base64' ? 'base64' : 'utf8'
    const text = Buffer.from(answer.json.content, encoding).toString('utf8')
    const pkg = JSON.parse(text)
    if (!pkg || typeof pkg !== 'object') return { pkg: null, rate: answer.rate, status: answer.status }
    return { pkg: normalizePackage(pkg), rate: answer.rate, status: answer.status }
  } catch {
    return { pkg: null, rate: answer.rate, status: answer.status }
  }
}

async function verifyRepo(fullName, branch) {
  const key = `${fullName}@${branch || 'default'}`
  const hit = cachedVerify(key)
  if (hit !== undefined) return hit
  let pkg = null
  let rate = null
  try {
    const contents = await fetchContentsPackage(fullName, branch)
    pkg = contents.pkg
    rate = contents.rate
  } catch {
    pkg = null
  }
  if (!pkg) pkg = await fetchRawPackage(fullName, branch)
  const value = pkg
    ? { pkg, isPlugin: Boolean(pkg.hasBundle || pkg.hasClient), unreadable: false, rate }
    : { pkg: null, isPlugin: false, unreadable: true, rate }
  verifyCache.set(key, { at: Date.now(), value })
  if (verifyCache.size > 500) {
    const oldest = [...verifyCache.entries()].slice(0, 100)
    for (const [k] of oldest) verifyCache.delete(k)
  }
  return value
}

function likelyPluginRepo(raw) {
  const text = `${raw.name || ''} ${raw.description || ''} ${(raw.topics || []).join(' ')}`.toLowerCase()
  return /(^|[^a-z])dsh([^a-z]|$)/.test(text) || text.includes('deepseek harness')
}

function repoItem(raw) {
  return {
    id: raw.id,
    fullName: raw.full_name,
    owner: raw.owner?.login || String(raw.full_name || '').split('/')[0] || '',
    name: raw.name,
    htmlUrl: raw.html_url,
    description: raw.description || '',
    stars: raw.stargazers_count || 0,
    forks: raw.forks_count || 0,
    language: raw.language || '',
    topics: Array.isArray(raw.topics) ? raw.topics.slice(0, 12) : [],
    updatedAt: raw.updated_at || null,
    pushedAt: raw.pushed_at || null,
    archived: Boolean(raw.archived),
    license: raw.license?.spdx_id || '',
    defaultBranch: raw.default_branch || 'HEAD',
    pkg: null,
    isPlugin: null,
    likelyPlugin: likelyPluginRepo(raw)
  }
}

/* ── 安装任务 ───────────────────────────────────────────────────────────── */

const GIT_SPEC_RE = /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#[A-Za-z0-9_./-]+)?$/
const RELEASE_SPEC_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/download\/[^\s"'<>]+$/
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function validSpec(spec) {
  return typeof spec === 'string' && (GIT_SPEC_RE.test(spec) || RELEASE_SPEC_RE.test(spec))
}

function detectProfileName(ctx) {
  try {
    const profile = ctx?.get?.('profileContext')
    const name = profile?.name || profile?.profileName || profile?.profile?.name
    if (typeof name === 'string' && name) return name
  } catch {
    /* 取不到就往下猜 */
  }
  for (const arg of process.argv || []) {
    const match = /[\\/]profiles[\\/]([A-Za-z0-9._-]+)[\\/]?$/.exec(String(arg))
    if (match) return match[1]
  }
  return 'desktop'
}

function pathExists(target) {
  try {
    return Boolean(target) && fs.existsSync(target)
  } catch {
    return false
  }
}

/**
 * 桌面版资源目录。Windows/Linux 是 <安装目录>/resources，
 * macOS 是 <App>.app/Contents/Resources，而 process.execPath 在
 * Contents/MacOS 下，所以要多试几个相对位置。
 */
function desktopResourceRoots() {
  const roots = []
  let exeDir = ''
  try {
    exeDir = path.dirname(process.execPath)
  } catch {
    exeDir = ''
  }
  if (!exeDir) return roots
  const bases = [exeDir, path.join(exeDir, '..'), path.join(exeDir, '..', '..')]
  for (const base of bases) {
    /* base 自己可能是 resources / Resources，也可能包含它们 */
    roots.push(base)
    roots.push(path.join(base, 'resources'))
    roots.push(path.join(base, 'Resources'))
  }
  const unique = []
  for (const root of roots) {
    const resolved = path.resolve(root)
    if (!unique.includes(resolved)) unique.push(resolved)
  }
  return unique
}

function resolveCliJs() {
  const relative = ['dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js']
  const candidates = []
  if (process.env.DSH_CLI_JS) candidates.push(process.env.DSH_CLI_JS)
  for (const root of desktopResourceRoots()) {
    candidates.push(path.join(root, 'app.asar', ...relative))
    candidates.push(path.join(root, 'app.asar.unpacked', ...relative))
  }
  for (const candidate of candidates) {
    if (pathExists(candidate)) return candidate
  }
  return null
}

function resolvePosixDsh() {
  if (process.env.DSH_CLI) return process.env.DSH_CLI
  const candidates = []
  for (const root of desktopResourceRoots()) {
    candidates.push(path.join(root, 'runtime', 'cli', 'bin', 'dsh'))
    candidates.push(path.join(root, 'runtime', 'cli', 'bin', 'dsh.js'))
  }
  try {
    const home = process.env.HOME || os.homedir()
    candidates.push(path.join(home, '.local', 'bin', 'dsh'))
    candidates.push('/usr/local/bin/dsh')
    candidates.push('/opt/homebrew/bin/dsh')
  } catch {
    /* ignore */
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) candidates.push(path.join(dir, 'dsh'))
  for (const candidate of candidates) {
    if (pathExists(candidate)) return candidate
  }
  return null
}

function cliInvocationFor(args) {
  const cli = resolveCliJs()
  if (cli) {
    return {
      command: process.execPath,
      args: ['--expose-internals', cli, ...args],
      env: { ELECTRON_RUN_AS_NODE: '1' }
    }
  }
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', 'dsh', ...args],
      env: {}
    }
  }
  /* macOS / Linux：优先用解析到的 dsh 可执行文件，其次交给 PATH */
  const dsh = resolvePosixDsh()
  return { command: dsh || 'dsh', args, env: {} }
}

function cliInvocation(profile, spec) {
  return cliInvocationFor(['plugin', '--profile', profile, 'add', spec])
}

/** 同步跑一次 DSH CLI（安装 / 修复 / dump-config 共用）。 */
function runCli(args, { timeout = 600000 } = {}) {
  const invocation = cliInvocationFor(args)
  const result = spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    env: { ...process.env, ...invocation.env }
  })
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    error: result.error ? String(result.error.message || result.error) : null
  }
}

/** 异步跑一个子进程；不阻塞事件循环，进度接口才能在安装/打包期间正常响应。 */
function spawnAsync(command, args, { timeout = 600000, env, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { windowsHide: true, env: { ...process.env, ...env } })
    } catch (error) {
      resolve({ ok: false, status: null, stdout: '', stderr: '', error: String(error?.message || error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (extra = {}) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const code = typeof child.exitCode === 'number' ? child.exitCode : null
      resolve({
        ok: code === 0 && !extra.timedOut,
        status: code,
        stdout,
        stderr,
        error: extra.timedOut ? 'timeout' : extra.error || null
      })
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish({ timedOut: true })
    }, timeout)
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < maxBuffer) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < maxBuffer) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => finish({ error: String(error?.message || error) }))
    child.on('close', (code) => {
      child.exitCode = code
      finish()
    })
  })
}

async function runCliAsync(args, { timeout = 600000 } = {}) {
  const invocation = cliInvocationFor(args)
  return spawnAsync(invocation.command, invocation.args, { timeout, env: invocation.env })
}

function findTarCommand() {
  return findTar()
}

async function tarAsync(args, { timeout = 600000 } = {}) {
  return spawnAsync(findTarCommand(), args, { timeout, env: {} })
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

function jobPaths(id) {
  return {
    state: path.join(JOBS_DIR, `${id}.json`),
    log: path.join(JOBS_DIR, `${id}.log`)
  }
}

function readJob(id) {
  if (!/^[A-Za-z0-9-]+$/.test(String(id || ''))) return null
  const { state, log } = jobPaths(id)
  const record = readJson(state, null)
  if (!record || typeof record !== 'object') return null
  let tail = ''
  try {
    const stat = fs.statSync(log)
    const start = Math.max(0, stat.size - 48 * 1024)
    const fd = fs.openSync(log, 'r')
    try {
      const buf = Buffer.alloc(stat.size - start)
      fs.readSync(fd, buf, 0, buf.length, start)
      tail = buf.toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    tail = ''
  }
  return { ...record, log: tail }
}

function startJob(ctx, { spec, repo, title }) {
  ensureDir(JOBS_DIR)
  const id = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  const { state, log } = jobPaths(id)
  const profile = detectProfileName(ctx)
  const record = {
    id,
    spec,
    repo,
    title: title || repo || spec,
    profile,
    phase: 'running',
    startedAt: nowIso(),
    finishedAt: null,
    exitCode: null,
    pid: null
  }
  writeJsonAtomic(state, record)

  const invocation = cliInvocation(profile, spec)
  const fd = fs.openSync(log, 'a')
  fs.writeSync(fd, `$ dsh plugin --profile ${profile} add ${spec}\n\n`)

  let child
  try {
    child = spawn(invocation.command, invocation.args, {
      cwd: os.homedir(),
      env: { ...process.env, ...invocation.env },
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      detached: false
    })
  } catch (error) {
    fs.closeSync(fd)
    record.phase = 'failed'
    record.failure = String(error?.message || error)
    record.finishedAt = nowIso()
    writeJsonAtomic(state, record)
    return record
  }

  record.pid = child.pid ?? null
  writeJsonAtomic(state, record)

  const finalize = (code, signal) => {
    try {
      fs.closeSync(fd)
    } catch {
      /* 已关闭 */
    }
    const current = readJson(state, record)
    current.phase = code === 0 ? 'done' : 'failed'
    current.exitCode = code
    if (signal) current.signal = signal
    current.finishedAt = nowIso()
    writeJsonAtomic(state, current)
  }

  child.on('error', (error) => {
    try {
      fs.writeSync(fd, `\n[dsh-plugin-store] 启动安装进程失败: ${String(error?.message || error)}\n`)
    } catch {
      /* ignore */
    }
    finalize(-1, null)
  })
  child.on('exit', (code, signal) => finalize(code, signal))

  return record
}

/* ── 备份 / 导出 ────────────────────────────────────────────────────────── */

const BACKUP_FORMAT = 'dsh-client-backup'
const BACKUP_FORMAT_VERSION = 1
const BACKUP_WORK_ROOT = path.join(STATE_DIR, 'backup')

function dshVersion() {
  const roots = []
  try {
    roots.push(path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh'))
    roots.push(path.join(path.dirname(process.execPath), 'resources', 'app.asar.unpacked', 'dsh'))
  } catch {
    /* ignore */
  }
  for (const arg of process.argv || []) {
    const text = String(arg).replace(/[\\/]+$/, '')
    if (/app\.asar[\\/]dsh$/i.test(text)) roots.push(text)
  }
  for (const root of roots) {
    const pkg = readJson(path.join(root, 'package.json'), null)
    if (pkg && typeof pkg.version === 'string') return pkg.version
  }
  return null
}

function pluginKind(spec) {
  const value = String(spec || '')
  if (value.startsWith('link:')) return 'local-dir'
  if (value.startsWith('file:')) return 'local-tarball'
  if (value.startsWith('github:') || value.startsWith('git+') || value.startsWith('git:')) return 'git'
  if (value.startsWith('http:') || value.startsWith('https:')) return 'url'
  return 'registry'
}

function safeFileName(value) {
  return String(value || 'plugin')
    .replace(/^@/, '')
    .replace(/[\\/:*?"<>|@]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 80)
}

function findTar() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const candidate = path.join(systemRoot, 'System32', 'tar.exe')
  try {
    if (fs.existsSync(candidate)) return candidate
  } catch {
    /* ignore */
  }
  return 'tar'
}

function treeSize(dir) {
  let total = 0
  const walk = (current) => {
    let entries = []
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const target = path.join(current, entry.name)
      if (entry.isDirectory()) walk(target)
      else {
        try {
          total += fs.statSync(target).size
        } catch {
          /* ignore */
        }
      }
    }
  }
  walk(dir)
  return total
}

function copyTreeFiltered(src, dest) {
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (source) => {
      const base = path.basename(source)
      return base !== 'node_modules' && base !== '.git' && base !== '.pnpm'
    }
  })
}

async function packPluginDir(src, outFile, workRoot) {
  const staging = path.join(workRoot, '.staging', safeFileName(path.basename(outFile, '.tgz')))
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(path.join(staging, 'package'), { recursive: true })
  copyTreeFiltered(src, path.join(staging, 'package'))
  await yieldToEventLoop()
  const result = await tarAsync(['-czf', outFile, '-C', staging, 'package'])
  fs.rmSync(staging, { recursive: true, force: true })
  if (!result.ok) {
    throw new Error(`tar 打包失败：${String(result.stderr || result.error || '').slice(0, 200)}`)
  }
  return outFile
}

async function zipDirectory(dir, outFile) {
  const result = await tarAsync(['-a', '-c', '-f', outFile, '-C', dir, '.'])
  if (result.ok) return
  const ps = await spawnAsync(
    process.env.ComSpec || 'cmd.exe',
    ['/d', '/s', '/c', 'powershell', '-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path '${dir}\\*' -DestinationPath '${outFile}' -Force`],
    { timeout: 600000 }
  )
  if (!ps.ok) {
    throw new Error(`创建 zip 失败：${String(result.stderr || ps.stderr || result.error || ps.error || '').slice(0, 300)}`)
  }
}

function backupStamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
}

function backupFileName() {
  return `dsh-backup-${safeFileName(os.hostname())}-${backupStamp()}.zip`
}

/* ── 备份安全：凭证 / API Key 永不落盘 ─────────────────────────────────── */

/** 键名精确命中才清空，避免误伤 tokenlog、tokenizer 这类正常配置。 */
const SENSITIVE_KEYS = new Set([
  'apikey',
  'api_key',
  'api-key',
  'accesstoken',
  'access_token',
  'access-token',
  'refreshtoken',
  'refresh_token',
  'refresh-token',
  'token',
  'secret',
  'clientsecret',
  'client_secret',
  'client-secret',
  'password',
  'passwd',
  'credential',
  'credentials',
  'authorization',
  'githubtoken',
  'privatekey',
  'private_key',
  'sessionkey',
  'session_key',
  'cookie'
])

const SECRET_VALUE = /^(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})$/

function isSensitiveKey(key) {
  return SENSITIVE_KEYS.has(String(key).toLowerCase())
}

/**
 * 递归清空 JSON 里的敏感字段；返回被清空的路径。
 * 值统一置为空串（恢复后由用户重新填写），保留字段结构，其他配置原样保留。
 */
function sanitizeJsonValue(value, redacted, prefix = '') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => sanitizeJsonValue(item, redacted, `${prefix}[${index}]`))
    return value
  }
  if (!value || typeof value !== 'object') return value
  for (const key of Object.keys(value)) {
    const childPath = prefix ? `${prefix}.${key}` : key
    const child = value[key]
    if (isSensitiveKey(key) && (typeof child === 'string' || typeof child === 'number')) {
      if (child !== '' && child !== 0) redacted.push(childPath)
      value[key] = ''
      continue
    }
    if (typeof child === 'string' && SECRET_VALUE.test(child)) {
      redacted.push(childPath)
      value[key] = ''
      continue
    }
    sanitizeJsonValue(child, redacted, childPath)
  }
  return value
}

/** 清理 YAML 里 `apiKey: xxx` / `token: xxx` 这类明文值，保留键与缩进。 */
function scrubYamlSecrets(text) {
  const redacted = []
  const cleaned = String(text).replace(
    /^(\s*)(apiKey|api_key|api-key|accessToken|refreshToken|token|secret|password)\s*:\s*(.+)$/gm,
    (match, indent, key, value) => {
      const trimmed = String(value).trim()
      if (!trimmed || trimmed === "''" || trimmed === '""') return match
      redacted.push(key)
      return `${indent}${key}: ''`
    }
  )
  return { text: cleaned, redacted }
}

/* ── 配置导入（加载备份） ──────────────────────────────────────────────── */

const IMPORT_DIR = path.join(STATE_DIR, 'imports')
const importProgressByProfile = new Map()

function setImportProgress(profile, patch) {
  const previous = importProgressByProfile.get(profile) || {}
  importProgressByProfile.set(profile, { ...previous, ...patch, updatedAt: Date.now() })
}

function importProgressOf(profile) {
  return importProgressByProfile.get(profile) || { active: false, percent: 0, stage: 'idle', detail: '' }
}

async function extractZip(zip, dir) {
  fs.mkdirSync(dir, { recursive: true })
  const result = await tarAsync(['-xf', zip, '-C', dir])
  if (!result.ok) throw new Error(`解压失败：${String(result.stderr || result.error || '').slice(0, 300)}`)
}

function readZipEntry(zip, entry) {
  const result = spawnSync('tar', ['-xOf', zip, entry], { encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 32 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`读取 ${entry} 失败：${String(result.stderr || '').slice(0, 300)}`)
  return String(result.stdout || '')
}

function mapSettingTarget(target) {
  if (target.startsWith('~/.dsh/')) return path.join(DSH_HOME, target.slice('~/.dsh/'.length))
  if (target.startsWith('<APPDATA>/')) {
    if (!process.env.APPDATA) return null
    return path.join(process.env.APPDATA, target.slice('<APPDATA>/'.length))
  }
  return null
}

/* ── 平台兼容判定（跨平台备份不丢插件） ───────────────────────────────── */

function platformAllows(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true
  const entries = list.map((item) => String(item).trim()).filter(Boolean)
  const negative = entries.filter((item) => item.startsWith('!'))
  if (negative.length) return !negative.includes(`!${value}`)
  return entries.includes(value)
}

function recordRunsOnCurrentPlatform(record) {
  return platformAllows(record?.platforms, process.platform) && platformAllows(record?.cpu, process.arch)
}

function platformLabel(record) {
  const parts = []
  if (Array.isArray(record?.platforms) && record.platforms.length) parts.push(`平台 ${record.platforms.join('/')}`)
  if (Array.isArray(record?.cpu) && record.cpu.length) parts.push(`架构 ${record.cpu.join('/')}`)
  return parts.join('，') || '平台不兼容'
}

function platformReason(record) {
  return `当前设备 ${process.platform}/${process.arch} 无法加载（要求 ${platformLabel(record)}）`
}

/** 在当前 DSH_HOME 根目录写一份平台差异说明，告诉用户哪些插件被保留但没加载。 */
function writePlatformNotes(profile, skipped) {
  const file = path.join(DSH_HOME, 'PLATFORM-NOTES.md')
  const lines = [
    '# 配置迁移 · 平台差异说明',
    '',
    `- 生成时间：${nowIso()}`,
    `- 当前平台：${process.platform} / ${process.arch}`,
    `- profile：${profile}`,
    '',
    '以下插件来自备份，但在当前平台**无法加载**，因此没有放进 `bundles`，DSH 不会尝试启动它们。',
    '它们仍保存在 profile 的 `dsh.profile.platformSkipped` 里，**下次备份会继续带上**；换回对应平台恢复即可重新启用。',
    '',
    ...skipped.map(
      (item) =>
        `- \`${item.name}\`${item.version ? ` ${item.version}` : ''} — ${item.reason || platformLabel(item)}（安装规格：\`${item.spec || '未知'}\`）`
    ),
    '',
    '如需在当前平台使用同等能力，请安装对应平台的插件；删除本文件不影响功能。',
    ''
  ]
  fs.writeFileSync(file, lines.join('\n'), 'utf8')
  return file
}

/**
 * 把恢复后的 profile 复制成一个普通 profile，跑一次 --dump-config。
 * 这是防止「恢复后 DSH 起不来」的关键闸门：bundles 里有装不上/装错的插件时，
 * 组合会直接失败，调用方据此回滚。
 */
async function validateProfileComposition(profile) {
  const profileDir = path.join(DSH_HOME, 'profiles', profile)
  const manifestPath = path.join(profileDir, 'package.json')
  if (!fs.existsSync(manifestPath)) return { ok: true, skipped: true, reason: 'profile 不存在' }
  const checkName = `importcheck-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const checkDir = path.join(DSH_HOME, 'profiles', checkName)
  let junction = null
  try {
    fs.mkdirSync(checkDir, { recursive: true })
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
    /* dump-config 不会解析模块，先自己逐个确认 bundle 真的能解析到，
       否则一个不存在的 core bundle 也会让校验「通过」，重启时才炸。 */
    const cli = resolveCliJs()
    const runtimeCandidates = []
    if (process.env.DSH_RUNTIME_MODULES) runtimeCandidates.push(process.env.DSH_RUNTIME_MODULES)
    if (cli) runtimeCandidates.push(path.resolve(path.dirname(cli), '..', '..', '..', '..', 'node_modules'))
    for (const root of desktopResourceRoots()) {
      runtimeCandidates.push(path.join(root, 'app.asar.unpacked', 'dsh', 'node_modules'))
      runtimeCandidates.push(path.join(root, 'app.asar', 'dsh', 'node_modules'))
    }
    try {
      const base = process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness')
        : ''
      if (base) {
        runtimeCandidates.push(path.join(base, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules'))
        runtimeCandidates.push(path.join(base, 'resources', 'app.asar', 'dsh', 'node_modules'))
      }
    } catch {
      /* ignore */
    }
    const runtimeModules = runtimeCandidates.find((candidate) => {
      /* 只认同时含 dsh-base 的目录；app.asar.unpacked 往往只有原生依赖，不能拿来判 core 包 */
      try {
        return fs.existsSync(path.join(candidate, '@deepseek-ai', 'dsh-base', 'package.json'))
      } catch {
        return false
      }
    })
    const profileModules = path.join(profileDir, 'node_modules')
    if (runtimeModules) {
      const unresolvable = []
      for (const name of bundles) {
        const inRuntime = fs.existsSync(path.join(runtimeModules, ...String(name).split('/'), 'package.json'))
        const inProfile = fs.existsSync(path.join(profileModules, ...String(name).split('/'), 'package.json'))
        if (!inRuntime && !inProfile) unresolvable.push(name)
      }
      if (unresolvable.length) {
        return { ok: false, skipped: false, detail: `bundles 无法解析：${unresolvable.join('、')}` }
      }
    } else {
      /* 普通 node 进程读不到 app.asar 里的 core 包，只能校验非 core 的本地 bundle */
      const unresolvable = bundles.filter(
        (name) =>
          !String(name).startsWith('@deepseek-ai/') &&
          !fs.existsSync(path.join(profileModules, ...String(name).split('/'), 'package.json'))
      )
      if (unresolvable.length) {
        return { ok: false, skipped: false, detail: `bundles 无法解析：${unresolvable.join('、')}` }
      }
    }
    manifest.name = `dsh-profile-${checkName}`
    fs.writeFileSync(path.join(checkDir, 'package.json'), JSON.stringify(manifest, null, 2), 'utf8')
    const sourceModules = path.join(profileDir, 'node_modules')
    const targetModules = path.join(checkDir, 'node_modules')
    if (fs.existsSync(sourceModules)) {
      fs.symlinkSync(sourceModules, targetModules, process.platform === 'win32' ? 'junction' : 'dir')
      junction = targetModules
    }
    const result = await runCliAsync(['--profile', checkName, '--dump-config'], { timeout: 180000 })
    if (result.ok) return { ok: true, skipped: false }
    const combined = `${result.error || ''}\n${result.stderr || ''}\n${result.stdout || ''}`
    if (/ENOENT|not recognized|不是内部或外部命令|找不到/i.test(combined)) {
      return { ok: true, skipped: true, reason: '找不到 DSH CLI，跳过组合校验' }
    }
    return { ok: false, skipped: false, detail: combined.slice(-3000) }
  } catch (error) {
    return { ok: false, skipped: false, detail: String(error?.message || error) }
  } finally {
    try {
      if (junction) fs.rmSync(junction, { force: true })
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(checkDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

/** 把备份里的插件 tgz 复制到持久目录，避免依赖指向导入临时目录（临时目录会被删）。 */
function persistImportArchive(plugin, workRoot) {
  const relative = String(plugin.archive || '').split('/').filter(Boolean)
  if (!relative.length) throw new Error('备份里的插件包路径为空')
  const source = path.join(workRoot, ...relative)
  if (!fs.existsSync(source)) throw new Error(`备份包不存在：${plugin.archive}`)
  const dir = path.join(STATE_DIR, 'imported')
  fs.mkdirSync(dir, { recursive: true })
  const fileName = `${safeFileName(plugin.name || 'plugin')}-${safeFileName(plugin.version || 'local')}.tgz`
  const target = path.join(dir, fileName)
  try {
    const sourceSize = fs.statSync(source).size
    const targetSize = fs.existsSync(target) ? fs.statSync(target).size : -1
    if (targetSize !== sourceSize) fs.copyFileSync(source, target)
  } catch {
    if (!fs.existsSync(target)) throw new Error(`复制备份包失败：${plugin.archive}`)
  }
  return target
}

/**
 * 计算真正能交给 `dsh plugin add` 的安装规格。
 * 兼容旧备份：registry 插件在旧 backup.json 里 restore 只有版本范围（如 ^0.8.1），
 * 直接当包名传给 pnpm 会失败，这里补上插件名。
 */
function resolveImportInstallSpec(plugin, workRoot) {
  if (plugin.archive) {
    const archive = persistImportArchive(plugin, workRoot)
    return `file:${archive.replace(/\\/g, '/')}`
  }
  const raw = String(plugin.restore || plugin.spec || '').trim()
  if (!raw) throw new Error('缺少安装规格')
  if (/^(github:|npm:|file:|link:|https?:)/i.test(raw)) return raw
  const name = String(plugin.name || '').trim()
  if (!name) throw new Error('缺少插件名')
  if (raw.startsWith(`${name}@`)) return raw
  return `${name}@${raw}`
}

/** 把导入任务真正写进当前 profile；失败会回滚 package.json / cordis.patch.yml。 */
async function applyImport({ profile, id, includeSecrets }) {
  const importRoot = path.join(IMPORT_DIR, id)
  const zip = path.join(importRoot, 'source.zip')
  if (!fs.existsSync(zip)) throw new Error('找不到已上传的备份文件')
  setImportProgress(profile, { active: true, percent: 3, stage: 'extract', detail: '' })
  const workRoot = path.join(importRoot, 'extract')
  fs.rmSync(workRoot, { recursive: true, force: true })
  await extractZip(zip, workRoot)
  const docPath = path.join(workRoot, 'backup.json')
  if (!fs.existsSync(docPath)) throw new Error('备份里缺少 backup.json')
  const doc = JSON.parse(fs.readFileSync(docPath, 'utf8'))
  if (doc.format !== BACKUP_FORMAT) throw new Error('不是本工具导出的备份文件')
  if (!Array.isArray(doc.plugins) || !Array.isArray(doc.settings)) throw new Error('backup.json 结构不完整')

  const profileDir = path.join(DSH_HOME, 'profiles', profile)
  const rollbackDir = path.join(importRoot, 'rollback')
  fs.mkdirSync(rollbackDir, { recursive: true })
  const manifestPath = path.join(profileDir, 'package.json')
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  const rollbackManifest = path.join(rollbackDir, 'package.json')
  const rollbackPatch = path.join(rollbackDir, 'cordis.patch.yml')
  if (fs.existsSync(manifestPath)) fs.copyFileSync(manifestPath, rollbackManifest)
  if (fs.existsSync(patchPath)) fs.copyFileSync(patchPath, rollbackPatch)

  const installed = []
  const failed = []
  const platformSkipped = []
  const warnings = Array.isArray(doc.warnings) ? [...doc.warnings] : []
  let mergedSkipped = []
  let restoredSettings = 0
  const skippedSettings = []

  try {
    setImportProgress(profile, { active: true, percent: 8, stage: 'install', detail: `${doc.plugins.length} 个插件` })
    for (const [index, plugin] of doc.plugins.entries()) {
      /* 先看备份里记录的 os/cpu：不兼容当前平台就保留、不加载 */
      if (!recordRunsOnCurrentPlatform(plugin)) {
        platformSkipped.push({
          name: plugin.name,
          version: plugin.version || null,
          spec: plugin.restore || plugin.spec || null,
          platforms: plugin.platforms || null,
          cpu: plugin.cpu || null,
          reason: platformReason(plugin)
        })
        continue
      }
      let spec
      try {
        spec = resolveImportInstallSpec(plugin, workRoot)
      } catch (error) {
        failed.push({ name: plugin.name, error: String(error?.message || error) })
        continue
      }
      if (!spec || typeof spec !== 'string') {
        failed.push({ name: plugin.name, error: '缺少安装规格' })
        continue
      }
      setImportProgress(profile, {
        active: true,
        percent: 8 + Math.round(((index + 1) / Math.max(1, doc.plugins.length)) * 52),
        stage: 'install',
        detail: plugin.name || spec
      })
      const result = await runCliAsync(['plugin', '--profile', profile, 'add', spec])
      if (result.ok) installed.push(plugin.name)
      else {
        const errorText = (result.stderr || result.stdout || result.error || '安装失败').slice(-1200)
        if (/EBADPLATFORM|ERR_PNPM_UNSUPPORTED_PLATFORM|Unsupported platform|not supported on (this|your) platform/i.test(errorText)) {
          /* 安装器按 os/cpu 拒绝了：同样按平台不兼容保留，不算 failed */
          platformSkipped.push({
            name: plugin.name,
            version: plugin.version || null,
            spec: plugin.restore || spec,
            platforms: plugin.platforms || null,
            cpu: plugin.cpu || null,
            reason: `安装被平台拒绝（${platformLabel(plugin)}）`,
            error: errorText.slice(-400)
          })
        } else {
          failed.push({ name: plugin.name, error: errorText })
        }
      }
    }

    if (failed.length) {
      /* 有插件没装上：先修复 node_modules，再从 bundles 里剔除它们 */
      await runCliAsync(['plugin', '--profile', profile, 'install'], { timeout: 300000 })
    }

    setImportProgress(profile, { active: true, percent: 72, stage: 'manifest', detail: 'cordis.patch.yml' })
    const nextPatch = path.join(workRoot, 'profile', 'cordis.patch.yml')
    if (fs.existsSync(nextPatch)) fs.copyFileSync(nextPatch, patchPath)

    setImportProgress(profile, { active: true, percent: 78, stage: 'bundles', detail: '' })
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const deps = manifest.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}
    const wanted = Array.isArray(doc?.profile?.bundles) ? doc.profile.bundles : []
    const skippedNames = new Set(platformSkipped.map((item) => item.name))
    const bundles = []
    const dropped = []
    for (const name of wanted) {
      const core = String(name).startsWith('@deepseek-ai/')
      if (core || Object.hasOwn(deps, name)) bundles.push(name)
      else if (!skippedNames.has(name)) dropped.push(name)
    }
    if (dropped.length) warnings.push(`未安装、已从 bundles 剔除：${dropped.join('、')}`)
    manifest.dsh = manifest.dsh || {}
    manifest.dsh.profile = manifest.dsh.profile || {}
    manifest.dsh.profile.bundles = bundles
    /* 平台不兼容的插件写回 profile 元数据，保证下次备份仍然带上 */
    const previousSkipped = Array.isArray(manifest?.dsh?.profile?.platformSkipped) ? manifest.dsh.profile.platformSkipped : []
    const installedNames = new Set(installed)
    mergedSkipped = previousSkipped.filter((item) => item && !installedNames.has(item.name))
    for (const item of platformSkipped) {
      const index = mergedSkipped.findIndex((existing) => existing.name === item.name)
      const entry = { ...item, platform: process.platform, addedAt: nowIso() }
      if (index >= 0) mergedSkipped[index] = { ...mergedSkipped[index], ...entry }
      else mergedSkipped.push(entry)
    }
    if (mergedSkipped.length) manifest.dsh.profile.platformSkipped = mergedSkipped
    else if (manifest.dsh.profile.platformSkipped) delete manifest.dsh.profile.platformSkipped
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

    setImportProgress(profile, { active: true, percent: 86, stage: 'validate', detail: '' })
    const validation = await validateProfileComposition(profile)
    if (!validation.ok) {
      /* 组合失败：回滚 manifest 和 patch，插件留在 node_modules 但不进 bundles */
      if (fs.existsSync(rollbackManifest)) fs.copyFileSync(rollbackManifest, manifestPath)
      if (fs.existsSync(rollbackPatch)) fs.copyFileSync(rollbackPatch, patchPath)
      else if (fs.existsSync(patchPath)) fs.rmSync(patchPath, { force: true })
      setImportProgress(profile, { active: false, percent: 0, stage: 'error', detail: '组合校验失败，已回滚' })
      return {
        ok: false,
        rolledBack: true,
        error: '恢复后 profile 组合校验失败，已回滚 package.json / cordis.patch.yml',
        detail: validation.detail,
        installed,
        failed,
        platformSkipped,
        dropped,
        warnings
      }
    }
    if (validation.skipped) warnings.push(validation.reason)

    /* 设置放到组合校验通过之后再写入：校验失败已回滚 manifest / patch，
       此时还没有覆盖用户设置，不会出现「导入失败但设置已经被改坏」的情况。 */
    setImportProgress(profile, { active: true, percent: 92, stage: 'settings', detail: '' })
    for (const setting of doc.settings) {
      if (!setting.target) continue
      /* 桌面窗口设置保存在 %APPDATA%，属于设备相关状态：不同机器/不同 DSH_HOME 导入时
         覆盖它会弄乱甚至损坏当前 DSH 的桌面配置，因此一律跳过并提示。 */
      if (String(setting.target).startsWith('<APPDATA>/')) {
        skippedSettings.push(String(setting.target))
        if (!warnings.includes('桌面窗口设置属于设备相关配置，已跳过导入')) {
          warnings.push('桌面窗口设置属于设备相关配置，已跳过导入')
        }
        continue
      }
      const base = path.basename(String(setting.archive || ''))
      if (base === '.credentials.yaml' && !includeSecrets) continue
      const source = path.join(workRoot, ...String(setting.archive || '').split('/'))
      if (!fs.existsSync(source)) continue
      const target = mapSettingTarget(String(setting.target))
      if (!target) continue
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.copyFileSync(source, target)
        restoredSettings += 1
      } catch (error) {
        warnings.push(`设置写入失败：${setting.target}`)
      }
    }

    let notesFile = null
    if (mergedSkipped.length) {
      try {
        notesFile = writePlatformNotes(profile, mergedSkipped)
      } catch {
        /* 说明文件写失败不影响恢复 */
      }
    }

    setImportProgress(profile, { active: false, percent: 100, stage: 'done', detail: '' })
    fs.rmSync(workRoot, { recursive: true, force: true })
    return {
      ok: true,
      profile,
      installed,
      failed,
      platformSkipped,
      dropped,
      restoredSettings,
      skippedSettings,
      bundles: bundles.length,
      notesFile,
      warnings,
      validation
    }
  } catch (error) {
    /* 任何异常都尽量把原始 manifest / patch 放回去 */
    try {
      if (fs.existsSync(rollbackManifest)) fs.copyFileSync(rollbackManifest, manifestPath)
      if (fs.existsSync(rollbackPatch)) fs.copyFileSync(rollbackPatch, patchPath)
    } catch {
      /* ignore */
    }
    setImportProgress(profile, { active: false, percent: 0, stage: 'error', detail: String(error?.message || error) })
    throw error
  }
}



const backupProgressByProfile = new Map()

function setBackupProgress(profile, patch) {
  const previous = backupProgressByProfile.get(profile) || {}
  backupProgressByProfile.set(profile, { ...previous, ...patch, updatedAt: Date.now() })
}

function clearBackupProgress(profile) {
  backupProgressByProfile.delete(profile)
}

/**
 * 收集一份备份。pack=false 时只统计（用于计划接口），不写文件。
 * 返回的 doc 会写进 zip 的 backup.json。
 *
 * 安全约束：登录凭证与 API Key **永远不进入备份**——
 * `.credentials.yaml` 不采集，所有 JSON/YAML 里的敏感字段在落盘前一律清空。
 */
async function collectBackup({ profile, mode = 'normal', includeSecrets = false, includeLocal, pack, workRoot, onProgress }) {
  const bundleMode = mode === 'bundle'
  const withSecrets = !bundleMode && includeSecrets === true
  const report = (percent, stage, detail = '') => {
    try {
      onProgress?.({ percent, stage, detail })
    } catch {
      /* 进度只是装饰，失败不影响导出 */
    }
  }
  const profileDir = path.join(DSH_HOME, 'profiles', profile)
  const manifest = readJson(path.join(profileDir, 'package.json'), {})
  const dependencies = manifest.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const settings = []
  const plugins = []
  const warnings = []
  let estimateBytes = 0

  const addSetting = (src, archive, target, kind) => {
    try {
      const stat = fs.statSync(src)
      if (!stat.isFile()) return
      estimateBytes += stat.size
      const record = { archive, target, kind, size: stat.size }
      settings.push(record)
      if (!pack) return
      const dest = path.join(workRoot, ...archive.split('/'))
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      let content = fs.readFileSync(src)
      const redacted = []
      if (bundleMode) {
        /* 整合包模式：JSON / YAML 里的凭证与 API Key 一律清空 */
        const ext = path.extname(src).toLowerCase()
        if (ext === '.json') {
          try {
            const parsed = JSON.parse(content.toString('utf8'))
            sanitizeJsonValue(parsed, redacted)
            if (redacted.length) content = Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
          } catch {
            /* 非法 JSON 原样保留 */
          }
        } else if (ext === '.yml' || ext === '.yaml') {
          const scrubbed = scrubYamlSecrets(content.toString('utf8'))
          if (scrubbed.redacted.length) {
            content = Buffer.from(scrubbed.text, 'utf8')
            redacted.push(...scrubbed.redacted)
          }
        }
      } else if (!withSecrets && path.basename(src) === 'dsh-plugin-store.json') {
        /* 普通备份不勾选凭据时，只抹掉商店自己的 GitHub Token */
        try {
          const parsed = JSON.parse(content.toString('utf8'))
          if (parsed.githubToken) {
            parsed.githubToken = ''
            content = Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
            redacted.push('githubToken')
          }
        } catch {
          /* 非法 JSON 原样保留 */
        }
      }
      if (redacted.length) record.redacted = [...new Set(redacted)]
      fs.writeFileSync(dest, content)
    } catch {
      /* 单个文件读不到不影响整体 */
    }
  }

  for (const file of ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml', 'compatibility.json']) {
    const src = path.join(profileDir, file)
    if (!fs.existsSync(src)) continue
    if (file === 'package.json' || file === 'pnpm-workspace.yaml') {
      addSetting(src, `profile/${file}`, null, 'reference')
    } else {
      addSetting(src, `profile/${file}`, `~/.dsh/profiles/${profile}/${file}`, 'profile')
    }
  }

  try {
    for (const entry of fs.readdirSync(DSH_HOME)) {
      if (!entry.toLowerCase().endsWith('.json')) continue
      const src = path.join(DSH_HOME, entry)
      addSetting(src, `settings/${entry}`, `~/.dsh/${entry}`, 'user')
    }
  } catch {
    /* ignore */
  }

  if (withSecrets) {
    const credentials = path.join(DSH_HOME, '.credentials.yaml')
    if (fs.existsSync(credentials)) {
      addSetting(credentials, 'settings/.credentials.yaml', '~/.dsh/.credentials.yaml', 'secret')
    }
  }

  const desktopSettings = process.env.APPDATA
    ? path.join(process.env.APPDATA, '@deepseek-ai', 'dsh-desktop', 'desktop', 'settings.json')
    : null
  if (desktopSettings && fs.existsSync(desktopSettings)) {
    addSetting(desktopSettings, 'settings/desktop-app-settings.json', '<APPDATA>/@deepseek-ai/dsh-desktop/desktop/settings.json', 'desktop')
  }

  report(12, 'settings', String(settings.length))
  await yieldToEventLoop()
  const pluginNames = Object.keys(dependencies)
  for (const [pluginIndex, name] of pluginNames.entries()) {
    await yieldToEventLoop()
    report(14 + Math.round((pluginIndex / Math.max(1, pluginNames.length)) * 62), 'plugin', name)
    const spec = typeof dependencies[name] === 'string' ? dependencies[name] : ''
    const kind = pluginKind(spec)
    const pkgDir = path.join(profileDir, 'node_modules', ...name.split('/'))
    const pkg = readJson(path.join(pkgDir, 'package.json'), null)
    const record = {
      name,
      version: pkg?.version || null,
      spec,
      kind,
      enabled: bundles.includes(name),
      bundle: Boolean(pkg?.dsh?.bundle) || bundles.includes(name),
      archive: null,
      /* registry 插件的 spec 只是版本范围（如 ^0.8.1），恢复时必须以 name@range 的形式交给 CLI；
         旧备份里可能仍是纯范围，由 resolveImportInstallSpec 兼容。 */
      restore: kind === 'registry' ? `${name}@${spec}` : spec,
      platforms: Array.isArray(pkg?.os) ? pkg.os : null,
      cpu: Array.isArray(pkg?.cpu) ? pkg.cpu : null,
      repository: typeof pkg?.repository === 'string' ? pkg.repository : pkg?.repository?.url || null
    }

    if (kind === 'local-dir' || kind === 'local-tarball') {
      const localPath = spec.slice(spec.indexOf(':') + 1)
      let stat = null
      try {
        stat = fs.statSync(localPath)
      } catch {
        stat = null
      }
      if (!stat) {
        record.note = '原路径不存在，未打包'
        warnings.push(`${name}：本地路径不存在（${localPath}）`)
      } else {
        estimateBytes += stat.isDirectory() ? treeSize(localPath) : stat.size
        if (bundleMode || includeLocal) {
          const fileName = `${safeFileName(name)}-${safeFileName(record.version || 'local')}.tgz`
          try {
            if (pack) {
              const dest = path.join(workRoot, 'plugins', fileName)
              fs.mkdirSync(path.dirname(dest), { recursive: true })
              if (stat.isDirectory()) await packPluginDir(localPath, dest, workRoot)
              else fs.copyFileSync(localPath, dest)
              // 不设单个插件大小上限：插件多大都打包，代价是备份文件和耗时随之增长。
              record.archive = `plugins/${fileName}`
              record.restore = `plugins/${fileName}`
              record.size = fs.statSync(dest).size
            } else {
              record.archive = `plugins/${fileName}`
              record.restore = `plugins/${fileName}`
            }
          } catch (error) {
            record.note = `打包失败：${String(error?.message || error)}`
            warnings.push(`${name}：${record.note}`)
          }
        } else {
          record.note = bundleMode ? '整合包模式未打包本地插件（路径缺失）' : '按选项未打包本地插件'
        }
      }
    }
    plugins.push(record)
  }
  report(78, 'plugins', String(plugins.length))

  /* 平台不兼容、暂时不加载的插件也要进备份，否则换平台后会丢插件 */
  const skippedMeta = Array.isArray(manifest?.dsh?.profile?.platformSkipped) ? manifest.dsh.profile.platformSkipped : []
  for (const item of skippedMeta) {
    if (!item || !item.name || pluginNames.includes(item.name)) continue
    const spec = typeof item.spec === 'string' ? item.spec : ''
    plugins.push({
      name: item.name,
      version: item.version || null,
      spec,
      kind: pluginKind(spec),
      enabled: false,
      bundle: true,
      archive: null,
      restore: spec,
      platforms: Array.isArray(item.platforms) ? item.platforms : null,
      cpu: Array.isArray(item.cpu) ? item.cpu : null,
      platformSkipped: true,
      note: `当前平台 ${process.platform} 不可用，已保留；换回对应平台恢复即可启用`
    })
    warnings.push(`${item.name}：当前平台不可用，已保留在备份中（不加载）`)
  }

  if (pack && workRoot) {
    try {
      fs.rmSync(path.join(workRoot, '.staging'), { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  const steps = [
    '把备份 zip 解压到一个临时目录',
    '逐个安装 plugins[]：有 archive 的执行 dsh plugin --profile <profile> add <解压目录>/<archive>；没有 archive 的执行 dsh plugin --profile <profile> add <spec>',
    '某个插件被拒绝时（incompatible with dsh）：先执行 dsh plugin --profile <profile> install 修复，再由用户决定跳过，或按其提示执行 allow-version <name>@<version> --dsh-version <当前版本> --accept-risk 后重试',
    `把 profile/cordis.patch.yml 复制到 ~/.dsh/profiles/${profile}/cordis.patch.yml（先备份原文件）`,
    `把 profile/package.json 的 dsh.profile.bundles 设为下面 profile.bundles 的内容（顺序照抄；不要整份覆盖 package.json）`,
    '把 settings/ 下 target 不为 null 的文件复制回对应位置；target 为 null 的（package.json、pnpm-workspace.yaml）只作参考',
    '重启 DSH'
  ]

  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    createdAt: nowIso(),
    source: {
      hostname: os.hostname(),
      platform: process.platform,
      dshVersion: dshVersion(),
      profile,
      dshHome: DSH_HOME
    },
    options: {
      mode,
      includeSecrets: withSecrets,
      includeLocalPlugins: bundleMode ? true : Boolean(includeLocal)
    },
    profile: {
      name: profile,
      bundles,
      dependencies,
      platformSkipped: skippedMeta
    },
    platformSkipped: skippedMeta,
    plugins,
    settings,
    warnings,
    restore: { steps },
    estimateBytes
  }
}

/** 备份 zip 内的平台说明文件（告诉用户哪些插件换了平台不会加载）。 */
function platformNotesMarkdown(doc) {
  const skipped = Array.isArray(doc.platformSkipped) ? doc.platformSkipped : []
  const constrained = (doc.plugins || []).filter(
    (item) => item && (Array.isArray(item.platforms) || Array.isArray(item.cpu))
  )
  const lines = [
    '# 平台差异说明',
    '',
    `- 备份来源平台：${doc.source?.platform || 'unknown'} / ${doc.source?.arch || process.arch}`,
    `- 导出时间：${doc.createdAt}`,
    '',
    '## 当前平台不可用、但已保留的插件',
    '',
    skipped.length
      ? [
          '这些插件在导出时无法在来源平台加载，已记录在 profile 的 `dsh.profile.platformSkipped`；',
          '恢复时如果目标平台也不兼容，会继续保持“保留但不加载”，下次备份仍会带上。',
          '',
          ...skipped.map(
            (item) =>
              `- \`${item.name}\`${item.version ? ` ${item.version}` : ''}：${item.reason || '平台不兼容'}；安装规格 \`${item.spec || '未知'}\``
          )
        ].join('\n')
      : '（无）',
    '',
    '## 带平台约束的插件',
    '',
    constrained.length
      ? constrained
          .map((item) => {
            const parts = []
            if (Array.isArray(item.platforms) && item.platforms.length) parts.push(`os: ${item.platforms.join('/')}`)
            if (Array.isArray(item.cpu) && item.cpu.length) parts.push(`cpu: ${item.cpu.join('/')}`)
            return `- \`${item.name}\`${item.version ? ` ${item.version}` : ''} — ${parts.join('，')}`
          })
          .join('\n')
      : '（无）',
    '',
    '## 恢复时如何处理',
    '',
    '- 平台不兼容的插件不会加入 `bundles`，DSH 不会尝试加载它们，因此不会导致启动失败。',
    '- 它们会写回 profile 的 `dsh.profile.platformSkipped`，不会从后续备份里丢失。',
    '- 换到对应平台后恢复同一份备份，即可重新安装并启用。',
    ''
  ]
  return lines.join('\n')
}

function restoreReadme(doc) {
  const lines = [
    '# DSH 配置迁移备份',
    '',
    `- 导出时间：${doc.createdAt}`,
    `- 来源设备：${doc.source.hostname}（${doc.source.platform}，DSH ${doc.source.dshVersion || 'unknown'}）`,
    `- 源 profile：${doc.profile.name}`,
    `- 插件：${doc.plugins.length} 个（打包 ${doc.plugins.filter((item) => item.archive).length} 个）`,
    `- 配置文件：${doc.settings.length} 个`,
    '',
    '这是一个**单文件**备份（zip），里面包含：',
    '',
    '- `backup.json` — 机器可读清单（插件、版本、安装参数、配置目标路径）',
    '- `PLATFORM-NOTES.md` — 平台差异说明（哪些插件在对应平台不可用、如何保留）',
    '- `profile/` — 原 profile 的 package.json、cordis.patch.yml、pnpm-workspace.yaml',
    '- `settings/` — 用户级设置（dsh-*.json、桌面端设置；凭据默认不打包）',
    '- `plugins/` — 本地插件的 tgz 包',
    '',
    '## 在新设备恢复',
    '',
    '把本文件交给 DSH 代理，并说明「读取这个备份并恢复插件和设置」。代理应当：',
    '',
    '1. 解压到一个临时目录',
    '2. 按 `backup.json` 的 `plugins[]` 逐个安装：',
    '   - 有 `archive` 的：`dsh plugin --profile <profile> add "<临时目录>/<archive>"`',
    '   - 没有 `archive` 的：`dsh plugin --profile <profile> add "<spec>"`',
    '   - 如果被拒绝（提示 `incompatible with dsh`）：先 `dsh plugin --profile <profile> install` 修复 node_modules；然后由用户决定跳过，或按提示执行 `dsh plugin --profile <profile> allow-version <name>@<version> --dsh-version <当前版本> --accept-risk` 再重试',
    '3. 把 `profile/cordis.patch.yml` 覆盖到 `~/.dsh/profiles/<profile>/cordis.patch.yml`（先备份原文件）',
    '4. 把 `profile/package.json` 里的 `dsh.profile.bundles` 改成 `backup.json` 的 `profile.bundles`（不要整份覆盖 package.json）',
    '5. 把 `settings/` 里 `target` 不为 null 的文件按 `backup.json` 的 `settings[].target` 复制回去；`target` 为 null 的只是参考',
    '6. 重启 DSH',
    '',
    '## 注意',
    '',
    '- `restore` 字段就是安装参数：本地插件指向 `plugins/*.tgz`，其余是原始 `name@version` / `github:` 规格。',
    doc.options.mode === 'bundle'
      ? '- 整合包模式：**不包含**登录凭证与 API Key（`.credentials.yaml`、GitHub Token、模型 Key 等）；恢复后请重新登录/填写。'
      : doc.options.includeSecrets
        ? '- 普通备份（已勾选凭据）：**包含**登录凭证与 Token 明文；请只保存在可信位置。'
        : '- 普通备份：未包含登录凭证；恢复后请重新填写。',
    '- 如果某插件没有 `archive` 且原规格是 `link:` / `file:`，说明它没有被打包，需要手动提供。',
    '- 版本豁免只对**精确的包版本 + DSH 版本**生效，属于风险操作；没有用户明确同意就不要自动授予。',
    ''
  ]
  if (doc.warnings.length) {
    lines.push('## 导出时的警告', '')
    for (const warning of doc.warnings) lines.push(`- ${warning}`)
    lines.push('')
  }
  return lines.join('\n')
}

/* ── HTTP 载体 ──────────────────────────────────────────────────────────── */

const inject = ['webServer', 'connection']

function resolveWebServer(ctx) {
  try {
    const viaGet = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
    if (viaGet) return viaGet
  } catch {
    /* 取不到就当没有 */
  }
  return ctx.webServer
}

function hasRoutes(server) {
  return Boolean(server && typeof server.register === 'function' && typeof server.tapIndex === 'function')
}

function apply(ctx) {
  const disposers = []
  const webServer = resolveWebServer(ctx)
  const log = (...args) => {
    try {
      ctx.logger?.info?.(`[${NS}]`, ...args)
    } catch {
      /* 日志失败不影响功能 */
    }
  }

  /* v0.4：把我们的插件源接进官方发现页；来源由本插件自己的本地路由提供。 */
  if (!hasRoutes(webServer)) {
    try {
      ctx.logger?.warn?.(`[${NS}] 当前 profile 没有可用的 webServer，插件商店的接口不会注册。`)
    } catch {
      /* ignore */
    }
    return
  }

  ensureDir(STATE_DIR)
  try {
    fs.rmSync(BACKUP_WORK_ROOT, { recursive: true, force: true })
  } catch {
    /* 上次崩溃留下的临时目录 */
  }

  const recentRequests = []

  /* 中文词库：先读磁盘缓存，再在后台按需刷新，不阻塞首屏。 */
  try {
    loadCatalogFromDisk()
    ensureCatalog().catch(() => {})
  } catch {
    /* 词库不可用不影响商店 */
  }

  function rejected(req, res) {
    try {
      const conn = (typeof ctx.get === 'function' ? ctx.get('connection') : undefined) || ctx.connection
      if (!conn || typeof conn.requestRejection !== 'function') return false
      const code = conn.requestRejection(req)
      if (code === undefined || code === null || code === false) return false
      res.statusCode = typeof code === 'number' ? code : 403
      res.end()
      return true
    } catch {
      return false
    }
  }

  function registerRoute(route, { publicRoute = false } = {}) {
    const inner = route.handler
    const wrapped = {
      ...route,
      handler: async (req, res) => {
        try {
          recentRequests.push({
            at: nowIso(),
            method: req.method || 'GET',
            path: String(req.url || '').split('?')[0]
          })
          if (recentRequests.length > 30) recentRequests.shift()
          if (!publicRoute && rejected(req, res)) return
          await inner(req, res)
        } catch (error) {
          try {
            if (!res.headersSent) {
              const body = Buffer.from(JSON.stringify({ ok: false, error: String(error?.message || error) }), 'utf8')
              res.writeHead(500, {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': String(body.length)
              })
              res.end(body)
            } else {
              res.end()
            }
          } catch {
            /* 连接已经断了 */
          }
        }
      }
    }
    return webServer.register(wrapped)
  }

  function sendJson(res, code, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': String(body.length)
    })
    res.end(body)
  }

  function readBody(req, limit = 128 * 1024) {
    return new Promise((resolve) => {
      let size = 0
      const chunks = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > limit) {
          req.destroy()
          resolve('')
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', () => resolve(''))
    })
  }

  function urlOf(req) {
    try {
      return new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      return new URL('http://127.0.0.1/')
    }
  }

  /* 官方 Discover 的索引文件：公开路由，供本机 pluginMarket 直接读取。 */
  disposers.push(
    registerRoute(
      {
        kind: 'exact',
        path: `${BASE}/market/index.json`,
        handler: (req, res) => {
          try {
            const body = fs.readFileSync(MARKET_FILE)
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Length': String(body.length)
            })
            res.end(body)
          } catch (error) {
            sendJson(res, 500, { ok: false, error: `插件索引不可用：${String(error?.message || error)}` })
          }
        }
      },
      { publicRoute: true }
    )
  )

  /* 在 HTTP 请求里登记来源，避开插件加载事务对 settings.update 的嵌套限制。 */
  disposers.push(
    registerRoute(
      {
        kind: 'exact',
        path: `${BASE}/market/register`,
        handler: async (req, res) => {
          const market = typeof ctx.get === 'function' ? ctx.get('pluginMarket') : undefined
          if (!market || typeof market.setIndexes !== 'function' || typeof market.listIndexes !== 'function') {
            sendJson(res, 503, { ok: false, error: 'pluginMarket 服务不可用' })
            return
          }
          try {
            let origin = ''
            try {
              origin = typeof webServer.getOrigin === 'function' ? webServer.getOrigin() : ''
            } catch {
              origin = ''
            }
            if (!origin) origin = `http://${req.headers.host || '127.0.0.1'}`
            const indexUrl = `${origin}${BASE}/market/index.json`
            const current = market
              .listIndexes()
              .map((item) => (item && typeof item.url === 'string' ? item.url : ''))
              .filter(Boolean)
            if (current.includes(indexUrl)) {
              Object.assign(marketState, { status: 'present', url: indexUrl, error: null, at: nowIso() })
              sendJson(res, 200, { ok: true, market: marketState })
              return
            }
            await market.setIndexes([...current, indexUrl])
            Object.assign(marketState, { status: 'registered', url: indexUrl, error: null, at: nowIso() })
            sendJson(res, 200, { ok: true, market: marketState })
          } catch (error) {
            const message = String(error?.message || error)
            Object.assign(marketState, { status: 'error', error: message, at: nowIso() })
            sendJson(res, 500, { ok: false, error: message, market: marketState })
          }
        }
      },
      { publicRoute: true }
    )
  )

  /* 健康检查：公开路由，方便确认插件是否活着、浏览器半侧是否已经加载。 */
  disposers.push(
    registerRoute(
      {
        kind: 'exact',
        path: `${BASE}/health`,
        handler: (req, res) => {
          let ping = null
          try {
            ping = JSON.parse(fs.readFileSync(PING_FILE, 'utf8'))
          } catch {
            ping = null
          }
          let jobs = 0
          try {
            jobs = fs.readdirSync(JOBS_DIR).filter((file) => file.endsWith('.json')).length
          } catch {
            jobs = 0
          }
          sendJson(res, 200, {
            ok: true,
            name: NS,
            version: VERSION,
            pid: process.pid,
            startedAt: STARTED_AT,
            profile: detectProfileName(ctx),
            cli: resolveCliJs(),
            dshVersion: dshVersion(),
            manager: Boolean(managerService()),
            market: marketState,
            ping,
            jobs,
            catalog: catalogPayload(),
            recent: recentRequests.slice(-20)
          })
        }
      },
      { publicRoute: true }
    )
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/ping`,
      handler: async (req, res) => {
        if ((req.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        let payload = {}
        try {
          payload = JSON.parse((await readBody(req)) || '{}')
        } catch {
          payload = {}
        }
        const record = {
          at: nowIso(),
          href: typeof payload?.href === 'string' ? payload.href.slice(0, 512) : null,
          clientVersion: typeof payload?.version === 'string' ? payload.version.slice(0, 64) : null,
          titlebar: payload?.titlebar === true,
          button: payload?.button === true,
          ui: payload?.ui && typeof payload.ui === 'object' ? payload.ui : null,
          error: typeof payload?.error === 'string' ? payload.error.slice(0, 600) : null
        }
        try {
          writeJsonAtomic(PING_FILE, record)
        } catch {
          /* ignore */
        }
        sendJson(res, 200, { ok: true, at: record.at })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/search`,
      handler: async (req, res) => {
        const url = urlOf(req)
        const q = (url.searchParams.get('q') || '').trim().slice(0, 120)
        const mode = url.searchParams.get('mode') === 'all' ? 'all' : 'dsh'
        const sort = url.searchParams.get('sort') || 'stars'
        const page = Math.min(Math.max(Number(url.searchParams.get('page')) || 1, 1), 10)
        const query = buildQuery(q, mode)
        const { sort: sortBy, order } = sortParam(sort)

        const answer = await github(
          `/search/repositories?q=${encodeURIComponent(query)}&sort=${sortBy}&order=${order}&per_page=${SEARCH_PER_PAGE}&page=${page}`
        )

        if (!answer.ok) {
          const message =
            answer.status === 403 || answer.status === 429
              ? 'GitHub API 触发限流，请稍后再试，或在设置里填一个 GitHub Token。'
              : `GitHub 搜索失败（HTTP ${answer.status}）`
          sendJson(res, 200, {
            ok: false,
            error: message,
            query,
            rate: answer.rate,
            items: []
          })
          return
        }

        const rawItems = Array.isArray(answer.json?.items) ? answer.json.items : []

        // 词库已就绪就立刻用；还在后台加载就先返回英文，客户端稍后补中文。
        await Promise.race([
          ensureCatalog().catch(() => null),
          new Promise((resolve) => setTimeout(resolve, 800))
        ])

        const items = rawItems.map((raw) => {
          const item = repoItem(raw)
          const hit = catalogLookup(item.fullName)
          if (hit) {
            item.zh = hit.zh
            item.en = hit.en
            item.npm = hit.npm
            item.catalogVersion = hit.version
            item.category = hit.category
            item.inCatalog = true
          }
          return item
        })

        sendJson(res, 200, {
          ok: true,
          query,
          page,
          total: answer.json?.total_count ?? items.length,
          incomplete: Boolean(answer.json?.incomplete_results),
          rate: answer.rate,
          catalog: catalogPayload(),
          items
        })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/resolve`,
      handler: async (req, res) => {
        const url = urlOf(req)
        const repo = (url.searchParams.get('repo') || '').trim()
        if (!REPO_RE.test(repo)) {
          sendJson(res, 400, { ok: false, error: '仓库名不合法' })
          return
        }
        const verified = await verifyRepo(repo, null)
        if (!verified || !verified.pkg || !verified.isPlugin) {
          sendJson(res, 200, {
            ok: false,
            code: verified && verified.pkg ? 'not-plugin' : 'unreadable',
            error: verified && verified.pkg
              ? '这个仓库的 package.json 没有声明 dsh.bundle / dsh.client，看起来不是 DSH 插件。'
              : '读不到这个仓库根目录的 package.json，无法确认它是不是 DSH 插件（也可能是 monorepo，插件在子目录里）。',
            pkg: verified?.pkg ?? null,
            rate: verified?.rate ?? null
          })
          return
        }
        const pkg = verified.pkg

        const release = await github(`/repos/${repo}/releases/latest`)
        if (release.ok && release.json) {
          const assets = Array.isArray(release.json.assets) ? release.json.assets : []
          const tarball = assets.find((asset) => /\.(tgz|tar\.gz)$/i.test(String(asset?.name || '')))
          if (tarball?.browser_download_url) {
            sendJson(res, 200, {
              ok: true,
              repo,
              spec: tarball.browser_download_url,
              kind: 'release',
              asset: tarball.name,
              version: pkg.version,
              packageName: pkg.name,
              tag: release.json.tag_name || null,
              pkg,
              rate: release.rate
            })
            return
          }
        }

        sendJson(res, 200, {
          ok: true,
          repo,
          spec: `github:${repo}`,
          kind: 'git',
          version: pkg.version,
          packageName: pkg.name,
          pkg
        })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/installed`,
      handler: (req, res) => {
        const profile = detectProfileName(ctx)
        const profileDir = path.join(DSH_HOME, 'profiles', profile)
        const manifest = readJson(path.join(profileDir, 'package.json'), {})
        const deps = manifest?.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}
        const bundles = new Set(Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : [])
        const items = Object.keys(deps).map((name) => {
          const dir = path.join(profileDir, 'node_modules', ...name.split('/'))
          const pkg = readJson(path.join(dir, 'package.json'), null)
          return {
            name,
            version: pkg?.version || null,
            spec: typeof deps[name] === 'string' ? deps[name] : null,
            bundle: bundles.has(name) || Boolean(pkg?.dsh?.bundle),
            hasClient: Boolean(pkg?.dsh?.client),
            repository: typeof pkg?.repository === 'string' ? pkg.repository : pkg?.repository?.url || null
          }
        })
        sendJson(res, 200, { ok: true, profile, items })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/catalog-status`,
      handler: (req, res) => {
        sendJson(res, 200, { ok: true, catalog: catalogPayload() })
      }
    })
  )

  /* ── 插件管理（启用 / 停用）────────────────────────────────────────────── */

  function managerService() {
    try {
      return ctx.get('pluginManager') || ctx.pluginManager || null
    } catch {
      return null
    }
  }

  const CORE_BUNDLES = new Set([
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    '@deepseek-ai/dsh-experimental-auto-review'
  ])

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/manager/list`,
      handler: async (req, res) => {
        const manager = managerService()
        if (!manager || typeof manager.listBundles !== 'function') {
          sendJson(res, 200, { ok: true, available: false, items: [], total: 0, enabled: 0 })
          return
        }
        const bundles = await manager.listBundles()
        const items = (Array.isArray(bundles) ? bundles : []).map((bundle) => {
          const core = CORE_BUNDLES.has(bundle.name)
          const self = bundle.name === NS
          const readOnlyReason = bundle.readOnlyReason || (core ? 'core' : self ? 'self' : null)
          return {
            name: bundle.name,
            version: bundle.version || null,
            description: bundle.description || bundle.meta?.description || null,
            enabled: Boolean(bundle.enabled),
            installed: Boolean(bundle.installed),
            official: Boolean(bundle.official),
            optional: Boolean(bundle.optional),
            removable: Boolean(bundle.removable),
            availability: bundle.availability || null,
            rows: Array.isArray(bundle.rows) ? bundle.rows.length : 0,
            readOnly: Boolean(readOnlyReason),
            readOnlyReason,
            error: bundle.error || null
          }
        })
        sendJson(res, 200, {
          ok: true,
          available: true,
          total: items.length,
          enabled: items.filter((item) => item.enabled).length,
          items
        })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/manager/toggle`,
      handler: async (req, res) => {
        if ((req.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        const manager = managerService()
        if (!manager || typeof manager.setBundleEnabled !== 'function') {
          sendJson(res, 503, { ok: false, error: '当前 profile 没有可用的插件管理器' })
          return
        }
        let payload = {}
        try {
          payload = JSON.parse((await readBody(req)) || '{}')
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid json' })
          return
        }
        const name = typeof payload.name === 'string' ? payload.name.trim() : ''
        if (!/^(@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name)) {
          sendJson(res, 400, { ok: false, error: '插件名不合法' })
          return
        }
        if (CORE_BUNDLES.has(name) || name === NS) {
          sendJson(res, 400, { ok: false, error: '这个插件包受保护，不能在商店里停用' })
          return
        }
        const result = await manager.setBundleEnabled(name, payload.enabled !== false)
        sendJson(res, 200, {
          ok: true,
          result: {
            application: result?.application || null,
            changed: Boolean(result?.changed),
            enabled: result?.enabled,
            restartReason: result?.restartReason || null,
            error: result?.error || null
          }
        })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/translate`,
      handler: async (req, res) => {
        const url = urlOf(req)
        const repos = (url.searchParams.get('repos') || '')
          .split(',')
          .map((repo) => repo.trim())
          .filter(Boolean)
          .slice(0, 60)
        if (!catalogMap) {
          await Promise.race([
            ensureCatalog().catch(() => null),
            new Promise((resolve) => setTimeout(resolve, 4000))
          ])
        }
        const items = {}
        for (const repo of repos) {
          const hit = catalogLookup(repo)
          if (hit) items[String(repo).toLowerCase()] = hit
        }
        sendJson(res, 200, { ok: true, catalog: catalogPayload(), items })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/backup/plan`,
      handler: async (req, res) => {
        const profile = detectProfileName(ctx)
        const doc = await collectBackup({ profile, includeLocal: true, pack: false, workRoot: null })
        sendJson(res, 200, {
          ok: true,
          plan: {
            profile,
            dshVersion: doc.source.dshVersion,
            plugins: doc.plugins.length,
            localPlugins: doc.plugins.filter((item) => item.kind === 'local-dir' || item.kind === 'local-tarball').length,
            settings: doc.settings.length,
            estimateBytes: doc.estimateBytes,
            platformSkipped: doc.platformSkipped,
            warnings: doc.warnings
          }
        })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/backup/progress`,
      handler: (req, res) => {
        const profile = detectProfileName(ctx)
        const progress = backupProgressByProfile.get(profile) || {
          active: false,
          percent: 0,
          stage: 'idle',
          detail: ''
        }
        sendJson(res, 200, { ok: true, progress })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/backup/export`,
      handler: async (req, res) => {
        if ((req.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        let payload = {}
        try {
          payload = JSON.parse((await readBody(req)) || '{}')
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid json' })
          return
        }
        const dir = path.resolve(String(payload.dir || ''))
        let stat = null
        try {
          stat = fs.statSync(dir)
        } catch {
          stat = null
        }
        if (!path.isAbsolute(dir) || !stat || !stat.isDirectory()) {
          sendJson(res, 400, { ok: false, error: '保存目录不存在或不可写' })
          return
        }
        const profile = detectProfileName(ctx)
        const workRoot = path.join(BACKUP_WORK_ROOT, `work-${Date.now().toString(36)}`)
        fs.mkdirSync(workRoot, { recursive: true })
        setBackupProgress(profile, {
          active: true,
          percent: 1,
          stage: 'start',
          detail: '',
          startedAt: Date.now(),
          error: null
        })
        try {
          const mode = payload.mode === 'bundle' ? 'bundle' : 'normal'
          const doc = await collectBackup({
            profile,
            mode,
            includeSecrets: mode === 'normal' && payload.includeSecrets === true,
            includeLocal: mode === 'bundle' ? true : payload.includeLocal !== false,
            pack: true,
            workRoot,
            onProgress: (progress) => setBackupProgress(profile, { ...progress, active: true })
          })
          delete doc.estimateBytes
          setBackupProgress(profile, { active: true, percent: 84, stage: 'manifest', detail: '' })
          fs.writeFileSync(path.join(workRoot, 'backup.json'), JSON.stringify(doc, null, 2), 'utf8')
          fs.writeFileSync(path.join(workRoot, 'RESTORE.md'), restoreReadme(doc), 'utf8')
          fs.writeFileSync(path.join(workRoot, 'PLATFORM-NOTES.md'), platformNotesMarkdown(doc), 'utf8')
          const fileName = backupFileName()
          const outFile = path.join(dir, fileName)
          setBackupProgress(profile, { active: true, percent: 88, stage: 'zip', detail: '' })
          await zipDirectory(workRoot, outFile)
          setBackupProgress(profile, { active: false, percent: 100, stage: 'done', detail: fileName })
          const size = fs.statSync(outFile).size
          sendJson(res, 200, {
            ok: true,
            file: fileName,
            path: outFile,
            size,
            plugins: doc.plugins.length,
            settings: doc.settings.length,
            warnings: doc.warnings
          })
        } catch (error) {
          setBackupProgress(profile, {
            active: false,
            percent: 0,
            stage: 'error',
            detail: String(error?.message || error)
          })
          throw error
        } finally {
          fs.rmSync(workRoot, { recursive: true, force: true })
        }
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/backup/file`,
      handler: async (req, res) => {
        const url = urlOf(req)
        const mode = url.searchParams.get('mode') === 'bundle' ? 'bundle' : 'normal'
        const includeLocal = mode === 'bundle' ? true : url.searchParams.get('local') !== '0'
        const includeSecrets = mode === 'normal' && url.searchParams.get('secrets') === '1'
        const profile = detectProfileName(ctx)
        const stamp = Date.now().toString(36)
        const workRoot = path.join(BACKUP_WORK_ROOT, `file-${stamp}`)
        const zipPath = path.join(BACKUP_WORK_ROOT, `file-${stamp}.zip`)
        fs.mkdirSync(workRoot, { recursive: true })
        setBackupProgress(profile, {
          active: true,
          percent: 1,
          stage: 'start',
          detail: '',
          startedAt: Date.now(),
          error: null
        })
        try {
          const doc = await collectBackup({
            profile,
            mode,
            includeSecrets,
            includeLocal,
            pack: true,
            workRoot,
            onProgress: (progress) => setBackupProgress(profile, { ...progress, active: true })
          })
          delete doc.estimateBytes
          setBackupProgress(profile, { active: true, percent: 84, stage: 'manifest', detail: '' })
          fs.writeFileSync(path.join(workRoot, 'backup.json'), JSON.stringify(doc, null, 2), 'utf8')
          fs.writeFileSync(path.join(workRoot, 'RESTORE.md'), restoreReadme(doc), 'utf8')
          fs.writeFileSync(path.join(workRoot, 'PLATFORM-NOTES.md'), platformNotesMarkdown(doc), 'utf8')
          setBackupProgress(profile, { active: true, percent: 88, stage: 'zip', detail: '' })
          await zipDirectory(workRoot, zipPath)
          const buffer = fs.readFileSync(zipPath)
          const fileName = backupFileName()
          setBackupProgress(profile, { active: false, percent: 100, stage: 'done', detail: fileName })
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${fileName}"`,
            'Content-Length': String(buffer.length),
            'Cache-Control': 'no-store'
          })
          res.end(buffer)
        } catch (error) {
          setBackupProgress(profile, {
            active: false,
            percent: 0,
            stage: 'error',
            detail: String(error?.message || error)
          })
          throw error
        } finally {
          fs.rmSync(workRoot, { recursive: true, force: true })
          fs.rmSync(zipPath, { force: true })
        }
      }
    })
  )

  /* 配置导入：上传 zip → 预览 → 应用（带组合校验与回滚）。 */
  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/import/upload`,
      handler: async (req, res) => {
        if ((req.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        const url = urlOf(req)
        const name = String(url.searchParams.get('name') || 'backup.zip').replace(/[\\/:*?"<>|]/g, '_').slice(-160)
        const id = randomUUID()
        const dir = path.join(IMPORT_DIR, id)
        fs.mkdirSync(dir, { recursive: true })
        const zip = path.join(dir, 'source.zip')
        await new Promise((resolve, reject) => {
          const stream = fs.createWriteStream(zip)
          req.on('error', reject)
          stream.on('error', reject)
          stream.on('finish', resolve)
          req.pipe(stream)
        })
        try {
          const doc = JSON.parse(readZipEntry(zip, 'backup.json'))
          if (doc.format !== BACKUP_FORMAT) throw new Error('不是本工具导出的备份文件')
          const settings = Array.isArray(doc.settings) ? doc.settings : []
          const hasSecrets = settings.some((item) => path.basename(String(item.archive || '')) === '.credentials.yaml')
          sendJson(res, 200, {
            ok: true,
            id,
            name,
            size: fs.statSync(zip).size,
            preview: {
              format: doc.format,
              formatVersion: doc.formatVersion || null,
              createdAt: doc.createdAt || null,
              profile: doc?.profile?.name || null,
              dshVersion: doc?.source?.dshVersion || null,
              plugins: Array.isArray(doc.plugins) ? doc.plugins.length : 0,
              settings: settings.length,
              bundles: Array.isArray(doc?.profile?.bundles) ? doc.profile.bundles.length : 0,
              hasSecrets,
              warnings: Array.isArray(doc.warnings) ? doc.warnings : []
            }
          })
        } catch (error) {
          fs.rmSync(dir, { recursive: true, force: true })
          sendJson(res, 400, { ok: false, error: String(error?.message || error) })
        }
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/import/apply`,
      handler: async (req, res) => {
        if ((req.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        let payload = {}
        try {
          payload = JSON.parse((await readBody(req)) || '{}')
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid json' })
          return
        }
        const id = String(payload.id || '')
        if (!/^[a-f0-9-]{36}$/i.test(id)) {
          sendJson(res, 400, { ok: false, error: '无效的导入任务' })
          return
        }
        const profile = detectProfileName(ctx)
        try {
          const result = await applyImport({ profile, id, includeSecrets: payload.includeSecrets === true })
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String(error?.message || error) })
        }
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/import/progress`,
      handler: (req, res) => {
        const profile = detectProfileName(ctx)
        sendJson(res, 200, { ok: true, progress: importProgressOf(profile) })
      }
    })
  )

  /* 演示视频：带 Range 的静态文件服务，供 <video> 全屏播放。 */
  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/demo/video`,
      handler: (req, res) => {
        let stat = null
        try {
          stat = fs.statSync(DEMO_FILE)
        } catch {
          stat = null
        }
        if (!stat || !stat.isFile()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('demo video not found')
          return
        }
        const total = stat.size
        const headers = {
          'Content-Type': 'video/mp4',
          Accept: 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=3600'
        }
        const range = req.headers?.range
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(String(range))
          if (match) {
            let start = match[1] === '' ? 0 : Number(match[1])
            let end = match[2] === '' ? total - 1 : Number(match[2])
            if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
              res.writeHead(416, { 'Content-Range': `bytes */${total}` })
              res.end()
              return
            }
            end = Math.min(end, total - 1)
            res.writeHead(206, {
              ...headers,
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Content-Length': String(end - start + 1)
            })
            fs.createReadStream(DEMO_FILE, { start, end }).pipe(res)
            return
          }
        }
        res.writeHead(200, { ...headers, 'Content-Length': String(total) })
        fs.createReadStream(DEMO_FILE).pipe(res)
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/config`,
      handler: async (req, res) => {
        const method = (req.method || 'GET').toUpperCase()
        if (method === 'GET') {
          const cfg = readConfig()
          sendJson(res, 200, {
            ok: true,
            config: {
              githubToken: maskToken(cfg.githubToken),
              tokenSet: Boolean(cfg.githubToken),
              sort: cfg.sort,
              mode: cfg.mode
            },
            file: CONFIG_FILE
          })
          return
        }
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        let payload = {}
        try {
          payload = JSON.parse((await readBody(req)) || '{}')
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid json' })
          return
        }
        const patch = {}
        if (typeof payload.githubToken === 'string') patch.githubToken = payload.githubToken.trim()
        if (typeof payload.sort === 'string') patch.sort = payload.sort
        if (typeof payload.mode === 'string') patch.mode = payload.mode
        const next = writeConfig(patch)
        verifyCache.clear()
        sendJson(res, 200, {
          ok: true,
          config: {
            githubToken: maskToken(next.githubToken),
            tokenSet: Boolean(next.githubToken),
            sort: next.sort,
            mode: next.mode
          }
        })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/install`,
      handler: async (req, res) => {
        if ((req.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        let payload = {}
        try {
          payload = JSON.parse((await readBody(req)) || '{}')
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid json' })
          return
        }
        const repo = typeof payload.repo === 'string' ? payload.repo.trim() : ''
        const spec = typeof payload.spec === 'string' ? payload.spec.trim() : ''
        if (!REPO_RE.test(repo)) {
          sendJson(res, 400, { ok: false, error: '仓库名不合法' })
          return
        }
        if (!validSpec(spec)) {
          sendJson(res, 400, { ok: false, error: '安装来源不合法（只接受 github:owner/repo 或 GitHub Release 包地址）' })
          return
        }
        if (spec.startsWith('github:') && spec.slice(7).split('#')[0] !== repo) {
          sendJson(res, 400, { ok: false, error: '安装来源与仓库不匹配' })
          return
        }
        const job = startJob(ctx, { spec, repo, title: payload.title })
        log(`install started`, job.id, spec)
        sendJson(res, 200, { ok: true, job })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/install-state`,
      handler: (req, res) => {
        const url = urlOf(req)
        const id = url.searchParams.get('id') || ''
        const job = readJob(id)
        if (!job) {
          sendJson(res, 404, { ok: false, error: '找不到这个安装任务' })
          return
        }
        sendJson(res, 200, { ok: true, job })
      }
    })
  )

  disposers.push(
    registerRoute({
      kind: 'exact',
      path: `${BASE}/cancel`,
      handler: async (req, res) => {
        if ((req.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        let payload = {}
        try {
          payload = JSON.parse((await readBody(req)) || '{}')
        } catch {
          payload = {}
        }
        const job = readJob(payload.id)
        if (!job) {
          sendJson(res, 404, { ok: false, error: '找不到这个安装任务' })
          return
        }
        if (job.phase !== 'running' || !job.pid) {
          sendJson(res, 200, { ok: true, job })
          return
        }
        try {
          spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'taskkill', '/PID', String(job.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore'
          })
        } catch {
          /* ignore */
        }
        sendJson(res, 200, { ok: true, pid: job.pid })
      }
    })
  )

  /* 路由注册完成后再登记来源；端口可能还没绑定，getOrigin() 失败就短重试。 */
  let marketAttempts = 0
  let marketTimer = null
  const startMarketSource = () => {
    marketTimer = null
    let origin = ''
    let originError = null
    try {
      origin = typeof webServer.getOrigin === 'function' ? webServer.getOrigin() : ''
    } catch (error) {
      originError = String(error?.message || error)
    }
    if (!origin) {
      marketAttempts += 1
      Object.assign(marketState, {
        status: 'waiting-origin',
        url: null,
        error: originError,
        at: nowIso()
      })
      if (marketAttempts <= 60) marketTimer = setTimeout(startMarketSource, 500)
      else log(`等待 webServer origin 超时，跳过官方插件源登记：${originError || 'unknown'}`)
      return
    }
    announceMarketSource(origin, log, (next) => {
      Object.assign(marketState, next, { at: nowIso() })
    })
  }
  startMarketSource()
  disposers.push(() => {
    if (marketTimer) clearTimeout(marketTimer)
  })

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* noop */
      }
    }
  })
}

/* 仅供测试脚本探测平台逻辑；正常运行不依赖它 */
export const __test =
  process.env.DSH_PLUGIN_STORE_TEST === '1'
    ? {
        desktopResourceRoots,
        resolveCliJs,
        resolvePosixDsh,
        cliInvocationFor,
        platformAllows,
        platformReason,
        platformNotesMarkdown,
        writePlatformNotes,
        applyImport,
        collectBackup,
        resolveImportInstallSpec,
        persistImportArchive
      }
    : null

export { apply, inject, NS as name }

