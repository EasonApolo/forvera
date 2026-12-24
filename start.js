#!/usr/bin/env node
'use strict'

// forvera 启动脚本（Node 版）：默认先构建，再后台拉起 server / app / app-ssr（生产模式）。
// 模式：默认(构建+生产启动) / --hmr(HMR 开发模式) / --stop(仅停止)。挂了就挂了，不做自动重启。

const { execSync, spawn, spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const http = require('http')
const https = require('https')
const { stop, pidsOnPort } = require('./stop')

const ROOT_DIR = __dirname
const APP_DIR = path.join(ROOT_DIR, 'app')
const SSR_DIR = path.join(ROOT_DIR, 'app-ssr')
const SERVER_DIR = path.join(ROOT_DIR, 'server')
const RUNTIME_DIR = path.join(ROOT_DIR, '.runtime')
const LOG_DIR = path.join(RUNTIME_DIR, 'logs')
const PID_DIR = path.join(RUNTIME_DIR, 'pids')

// ── 工具函数 ──
const asyncSleep = ms => new Promise(r => setTimeout(r, ms))

// 阻塞式 sleep（无外部依赖），用于停止流程里的短暂等待。
function sleepSync(seconds) {
  const sab = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(sab, 0, 0, Math.round(seconds * 1000))
}

function envOr(name, def) {
  const v = process.env[name]
  return v !== undefined && v !== '' ? v : def
}

function commandExists(name) {
  return spawnSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' }).status === 0
}

// 读取 .env 并写入 process.env（与 bash `set -a; source .env` 语义一致，会覆盖同名变量）。
function loadEnv() {
  const envFile = path.join(ROOT_DIR, '.env')
  if (!fs.existsSync(envFile)) return
  const lines = fs.readFileSync(envFile, 'utf8').split('\n')
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '')
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    process.env[key] = val
  }
  repairProxyEnv()
  console.log(`[env] loaded ${envFile}`)
}

// npm 会用 new URL() 解析代理。值为 host:port 时补上 http://，否则安装依赖直接失败。
function repairProxyEnv() {
  const keys = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']
  for (const key of keys) {
    const val = process.env[key]
    if (!val) continue
    try {
      new URL(val)
    } catch {
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(val)) {
        process.env[key] = `http://${val}`
      }
    }
  }
}

// 以 shell 执行命令，默认继承 stdio；allowFail 时吞掉错误。
function run(cmd, { cwd = ROOT_DIR, allowFail = false } = {}) {
  try {
    execSync(cmd, { stdio: 'inherit', cwd, env: process.env })
    return true
  } catch (err) {
    if (allowFail) return false
    throw err
  }
}

// 执行命令并返回 stdout 文本，出错时返回空串。
function capture(cmd) {
  try {
    return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'], env: process.env }).toString()
  } catch {
    return ''
  }
}

function parsePids(text) {
  return text
    .split(/\s+/)
    .map(s => s.trim())
    .filter(s => /^\d+$/.test(s))
    .map(Number)
}

// ── 停止相关 ──
function waitPortFree(port) {
  for (let i = 0; i < 10; i++) {
    if (pidsOnPort(port).length === 0) return true
    sleepSync(1)
  }
  console.log(`[pre] Warning: port ${port} still in use after waiting`)
  return false
}

// ── 健康检查 ──
function httpProbe(url, insecure, timeoutMs = 5000) {
  return new Promise(resolve => {
    const lib = url.startsWith('https') ? https : http
    const req = lib.get(url, { rejectUnauthorized: !insecure, timeout: timeoutMs }, res => {
      res.resume()
      resolve(res.statusCode || 0)
    })
    req.on('error', () => resolve(0))
    req.on('timeout', () => {
      req.destroy()
      resolve(0)
    })
  })
}

async function waitForHttp(name, url, logFile, retries = 20, insecure = false) {
  for (let i = 0; i < retries; i++) {
    const code = await httpProbe(url, insecure)
    if (code) {
      console.log(`[${name}] health check passed: ${url}`)
      return true
    }
    await asyncSleep(1000)
  }
  console.log(`[${name}] health check failed: ${url}`)
  if (fs.existsSync(logFile)) {
    console.log(`----- ${name} log tail -----`)
    console.log(capture(`tail -n 80 ${JSON.stringify(logFile)}`))
    console.log('---------------------------')
  }
  return false
}

// ── SEO：文章列表注入 ──
function fetchJson(url, insecure) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http
    const req = lib.get(url, { rejectUnauthorized: !insecure, timeout: 10000 }, res => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`))
        try {
          resolve(JSON.parse(body))
        } catch (err) {
          reject(err)
        }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('timeout'))
    })
  })
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

const SEO_MARK_START = '<!-- seo-post-links:start -->'
const SEO_MARK_END = '<!-- seo-post-links:end -->'

/**
 * SEO 产物生成（每次启动后执行，均带标记幂等）：
 * 1. 把文章列表以隐藏 <a> 注入 dist/index.html：爬虫可见（能顺着链接进入文章页），
 *    页面不可见（hidden 属性，且在 #app 之外不影响挂载）。
 * 2. 生成 dist/sitemap.xml 兜底文件（serve-static 会优先实时生成 sitemap/robots.txt，
 *    文章变动自动反映，无需重新部署；此文件仅在 API 不可用时兜底）。
 */
async function buildSeoArtifacts(cfg, proto, insecure) {
  const indexPath = path.join(APP_DIR, 'dist', 'index.html')
  try {
    const posts = await fetchJson(`${proto}://127.0.0.1:${cfg.SERVER_PORT}/api/post`, insecure)
    if (!Array.isArray(posts) || posts.length === 0) {
      console.log('[seo] No posts returned, skip SEO artifacts')
      return
    }
    const site = `https://${cfg.CADDY_DOMAIN}`

    const links = posts
      .filter(post => post && post._id)
      .map(post => `      <a href="/post/${post._id}">${escapeHtml(post.title || post._id)}</a>`)
      .join('\n')
    const block = `    ${SEO_MARK_START}\n    <div hidden id="seo-post-links">\n${links}\n    </div>\n    ${SEO_MARK_END}\n  `
    let html = fs.readFileSync(indexPath, 'utf8')
    const start = html.indexOf(SEO_MARK_START)
    const end = html.indexOf(SEO_MARK_END)
    if (start !== -1 && end !== -1) {
      html = html.slice(0, start) + html.slice(end + SEO_MARK_END.length)
    }
    html = html.replace('</body>', `${block}</body>`)
    fs.writeFileSync(indexPath, html)

    const urls = [
      `  <url><loc>${site}/</loc></url>`,
      ...posts
        .filter(post => post && post._id)
        .map(post => {
          const lastmod = post.updated_time
            ? new Date(post.updated_time).toISOString().slice(0, 10)
            : ''
          return `  <url><loc>${site}/post/${post._id}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`
        }),
    ]
    const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`
    fs.writeFileSync(path.join(APP_DIR, 'dist', 'sitemap.xml'), sitemap)

    console.log(`[seo] Injected ${posts.length} post links into ${indexPath}`)
    console.log(`[seo] Wrote sitemap with ${urls.length} urls -> ${path.join(APP_DIR, 'dist', 'sitemap.xml')}`)
  } catch (err) {
    console.log(`[seo] Warning: failed to build SEO artifacts: ${err.message}`)
  }
}

// ── Caddy ──
function installCaddyIfNeeded() {
  if (commandExists('caddy')) return
  console.log('[caddy] Installing Caddy...')
  run('apt-get update')
  run('apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl')
  run(
    "curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg"
  )
  run(
    "curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null"
  )
  run('apt-get update')
  run('apt-get install -y caddy')
}

function configureCaddy() {
  run(`cp ${JSON.stringify(path.join(ROOT_DIR, 'Caddyfile'))} /etc/caddy/Caddyfile`)
  run('caddy validate --config /etc/caddy/Caddyfile')
  run('systemctl enable caddy >/dev/null 2>&1', { allowFail: true })
  if (spawnSync('systemctl', ['is-active', '--quiet', 'caddy']).status === 0) {
    run('systemctl reload caddy')
  } else {
    run('systemctl start caddy')
  }
}

// ── 配置 ──
function buildConfig() {
  return {
    APP_PORT: Number(envOr('APP_PORT', '10000')),
    SSR_PORT: Number(envOr('SSR_PORT', '10001')),
    SERVER_PORT: Number(envOr('SERVER_PORT', '3000')),
    ENABLE_CADDY: envOr('ENABLE_CADDY', '1'),
    CADDY_DOMAIN: envOr('CADDY_DOMAIN', 'eason-s.life'),
    SSL_CERT_PATH: envOr('SSL_CERT_PATH', '/etc/letsencrypt/live/eason-s.life/fullchain.pem'),
    SSL_KEY_PATH: envOr('SSL_KEY_PATH', '/etc/letsencrypt/live/eason-s.life/privkey.pem'),
    FORVERA_FORCE_HTTP: envOr('FORVERA_FORCE_HTTP', '1'),
    NPM_REGISTRY: envOr('NPM_REGISTRY', 'https://registry.npmmirror.com'),
    SHARP_BINARY_HOST: envOr('SHARP_BINARY_HOST', 'https://npmmirror.com/mirrors/sharp'),
    SHARP_LIBVIPS_HOST: envOr('SHARP_LIBVIPS_HOST', 'https://npmmirror.com/mirrors/sharp-libvips'),
  }
}

// 是否走 https 健康检查：非强制 http 且证书存在时用 https。
function useHttps(cfg) {
  return (
    cfg.FORVERA_FORCE_HTTP !== '1' &&
    fs.existsSync(cfg.SSL_CERT_PATH) &&
    fs.existsSync(cfg.SSL_KEY_PATH)
  )
}

// ── 主流程 ──
async function main({ hmr = false } = {}) {
  loadEnv()
  const cfg = buildConfig()

  // [0/5] 配置环境变量与 npm 镜像，并准备运行时目录
  console.log('[0/5] Configuring environment and npm mirrors...')
  run(`npm config set registry ${JSON.stringify(cfg.NPM_REGISTRY)}`)
  process.env.npm_config_registry = cfg.NPM_REGISTRY
  process.env.npm_config_sharp_binary_host = cfg.SHARP_BINARY_HOST
  process.env.npm_config_sharp_libvips_binary_host = cfg.SHARP_LIBVIPS_HOST
  process.env.npm_config_sharp_dist_base_url = cfg.SHARP_LIBVIPS_HOST
  process.env.SHARP_DIST_BASE_URL = cfg.SHARP_LIBVIPS_HOST

  fs.mkdirSync(LOG_DIR, { recursive: true })
  fs.mkdirSync(PID_DIR, { recursive: true })
  fs.mkdirSync(path.join(ROOT_DIR, '..', 'assets'), { recursive: true })

  // [1/5] 停止已有服务并等待端口释放
  console.log('[1/5] Stopping existing services...')
  stop()
  waitPortFree(cfg.SERVER_PORT)
  waitPortFree(cfg.APP_PORT)
  waitPortFree(cfg.SSR_PORT)

  // [2/5] 安装依赖（备份功能依赖 zip，缺失则直接退出）
  console.log('[2/5] Installing dependencies...')
  if (!commandExists('zip')) {
    console.log('[pre] Error: zip not found. Please install zip manually and re-run this script.')
    process.exit(1)
  }
  console.log('[deps] Installing server dependencies...')
  run('npm install', { cwd: SERVER_DIR })
  console.log('[deps] Installing app dependencies...')
  run('npm install', { cwd: APP_DIR })
  console.log('[deps] Installing app-ssr dependencies...')
  run('npm install', { cwd: SSR_DIR })

  // [3/5] 构建前后端产物（HMR 模式下跳过构建）
  if (hmr) {
    console.log('[3/5] HMR mode enabled, skipping production build...')
  } else {
    console.log('[3/5] Building server, app, and app-ssr...')
    console.log('[build] Building server...')
    run('npm run build', { cwd: SERVER_DIR })
    console.log('[build] Building app...')
    run('npm run build', { cwd: APP_DIR })
    console.log('[build] Building app-ssr...')
    run('npm run build', { cwd: SSR_DIR })
  }

  // [4/5] 后台启动 server、app 与 app-ssr（崩溃不自动重启）
  console.log(`[4/5] Starting services in background (${hmr ? 'HMR' : 'prod'} mode)...`)
  process.env.FORVERA_ROOT_DIR = ROOT_DIR
  // 后端：HMR 模式使用 nest start --watch，生产模式运行构建产物
  const serverOut = fs.openSync(path.join(LOG_DIR, 'server.log'), 'a')
  const serverArgs = hmr ? ['run', 'start:dev'] : ['run', 'start:prod']
  const serverChild = spawn('npm', serverArgs, {
    cwd: SERVER_DIR,
    detached: true,
    stdio: ['ignore', serverOut, serverOut],
    env: process.env,
  })
  serverChild.unref()
  fs.writeFileSync(path.join(PID_DIR, 'server.pid'), String(serverChild.pid))

  // 前端 SPA：HMR 模式使用 Vite dev server，生产模式使用静态服务
  const appOut = fs.openSync(path.join(LOG_DIR, 'app.log'), 'a')
  const appChild = hmr
    ? spawn('npm', ['run', 'dev', '--', '--host', '0.0.0.0', '--port', String(cfg.APP_PORT)], {
        cwd: APP_DIR,
        detached: true,
        stdio: ['ignore', appOut, appOut],
        env: process.env,
      })
    : spawn(process.execPath, [path.join(APP_DIR, 'serve-static.js')], {
        cwd: APP_DIR,
        detached: true,
        stdio: ['ignore', appOut, appOut],
        env: {
          ...process.env,
          APP_PORT: String(cfg.APP_PORT),
          SERVER_PORT: String(cfg.SERVER_PORT),
          CADDY_DOMAIN: cfg.CADDY_DOMAIN,
          SSL_CERT_PATH: cfg.SSL_CERT_PATH,
          SSL_KEY_PATH: cfg.SSL_KEY_PATH,
          FORVERA_FORCE_HTTP: cfg.FORVERA_FORCE_HTTP,
        },
      })
  appChild.unref()
  fs.writeFileSync(path.join(PID_DIR, 'app.pid'), String(appChild.pid))

  // 文章页 SSR：HMR 模式使用 next dev，生产模式使用 next start
  const ssrOut = fs.openSync(path.join(LOG_DIR, 'ssr.log'), 'a')
  const ssrArgs = hmr
    ? ['run', 'dev', '--', '-H', '0.0.0.0', '-p', String(cfg.SSR_PORT)]
    : ['run', 'start', '--', '-p', String(cfg.SSR_PORT)]
  const ssrChild = spawn('npm', ssrArgs, {
    cwd: SSR_DIR,
    detached: true,
    stdio: ['ignore', ssrOut, ssrOut],
    env: process.env,
  })
  ssrChild.unref()
  fs.writeFileSync(path.join(PID_DIR, 'ssr.pid'), String(ssrChild.pid))

  // 等待前后端健康检查通过
  const https_ = useHttps(cfg)
  const proto = https_ ? 'https' : 'http'
  const insecure = https_

  const started = [
    ['server', serverChild.pid, path.join(LOG_DIR, 'server.log')],
    ['app', appChild.pid, path.join(LOG_DIR, 'app.log')],
    ['ssr', ssrChild.pid, path.join(LOG_DIR, 'ssr.log')],
  ]
  for (const [name, pid, logFile] of started) {
    try {
      process.kill(pid, 0)
    } catch {
      console.log(`[${name}] exited during startup, pid ${pid}`)
      if (fs.existsSync(logFile)) console.log(capture(`tail -n 40 ${JSON.stringify(logFile)}`))
      throw new Error(`${name} exited during startup`)
    }
  }

  const serverOk = await waitForHttp(
    'server',
    `${proto}://127.0.0.1:${cfg.SERVER_PORT}/`,
    path.join(LOG_DIR, 'server.log'),
    hmr ? 45 : 20,
    insecure
  )
  const ssrOk = await waitForHttp(
    'ssr',
    `http://127.0.0.1:${cfg.SSR_PORT}/`,
    path.join(LOG_DIR, 'ssr.log'),
    hmr ? 45 : 30,
    false
  )
  const appOk = await waitForHttp(
    'app',
    `${hmr ? 'http' : proto}://127.0.0.1:${cfg.APP_PORT}/`,
    path.join(LOG_DIR, 'app.log'),
    20,
    hmr ? false : insecure
  )
  if (!serverOk || !appOk || !ssrOk) {
    throw new Error('health check failed')
  }

  // 生产模式下生成 SEO 产物：首页注入隐藏文章链接 + sitemap.xml
  if (!hmr) {
    await buildSeoArtifacts(cfg, proto, insecure)
  }

  // [5/5] 配置 Caddy（仅在 root + systemctl 环境下安装并加载配置）
  console.log('[5/5] Configuring Caddy...')
  if (cfg.ENABLE_CADDY === '1') {
    if (process.getuid && process.getuid() !== 0) {
      console.log(
        '[caddy] Warning: ENABLE_CADDY=1 but current user is not root, skipping Caddy setup (80/443 will not be managed by this script)'
      )
    } else if (!commandExists('systemctl')) {
      console.log(
        '[caddy] Warning: systemctl not found, skipping Caddy setup (80/443 will not be managed by this script)'
      )
    } else {
      installCaddyIfNeeded()
      configureCaddy()
      console.log(`[caddy] Ready: https://${cfg.CADDY_DOMAIN}`)
    }
  }

  const serverPid = fs.readFileSync(path.join(PID_DIR, 'server.pid'), 'utf8').trim()
  const appPid = fs.readFileSync(path.join(PID_DIR, 'app.pid'), 'utf8').trim()
  const ssrPid = fs.readFileSync(path.join(PID_DIR, 'ssr.pid'), 'utf8').trim()
  console.log('')
  console.log(`Server started (pid=${serverPid}, port=${cfg.SERVER_PORT})`)
  console.log(`App started    (pid=${appPid}, port=${cfg.APP_PORT})`)
  console.log(`SSR started    (pid=${ssrPid}, port=${cfg.SSR_PORT})`)
  console.log(`Logs: ${path.join(LOG_DIR, 'server.log')}, ${path.join(LOG_DIR, 'app.log')}, ${path.join(LOG_DIR, 'ssr.log')}`)
  console.log(`PIDs: ${path.join(PID_DIR, 'server.pid')}, ${path.join(PID_DIR, 'app.pid')}, ${path.join(PID_DIR, 'ssr.pid')}`)
}

// ── 入口分发 ──
const mode = process.argv[2]
if (mode === '--stop') {
  loadEnv()
  stop()
  process.exit(0)
} else {
  main({ hmr: mode === '--hmr' }).catch(err => {
    console.error(err)
    process.exit(1)
  })
}
