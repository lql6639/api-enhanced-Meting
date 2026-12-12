/**
 * 远程 cookie 源
 *
 * 设计要点：
 *  - 进程内缓存（默认 10 分钟），每个冷启动实例只拉一次，不给上游添压力
 *  - 并发合并：同一时刻多个请求只发一次 HTTP
 *  - 失败不致命：先继续用旧 cookie（过期也强于匿名），拉不到再回落到
 *    环境变量 TENCENT_COOKIE，最后才是匿名
 *  - 失败后 30 秒内不再重试，避免上游挂掉时把 /meting 拖慢
 */

const axios = require('axios')
const logger = require('./logger')

// 内置双源，覆盖两类出口网络：
//  1) workers.dev 默认域 —— 不受 Cloudflare zone 级安全设置（Bot Fight Mode /
//     Security Level）管辖，Vercel 等海外出口可直连；国内 DNS 被污染
//  2) 自定义域 —— 国内 IP 直接放行；海外出口会被 CF 弹人机验证（403）
//
// 顺序按出口位置决定（见 endpoints）：国内先打自定义域、Vercel 先打 workers.dev。
// 顺序搞反不会报错，但先打不可达的源要白等满 5s 超时才回退，冷启动会明显变慢。
const WORKERS_URL = 'https://api-server.koizora.workers.dev/v1/stats/cookie'
const CUSTOM_URL = 'https://server.lovlin.cn/v1/stats/cookie'
const DEFAULT_URL = `${WORKERS_URL},${CUSTOM_URL}`
const OK_TTL = 10 * 60 * 1000
const FAIL_TTL = 30 * 1000
const TIMEOUT = 5000

// QQ 音乐凭据特征：拿到的内容必须至少有其中一项，否则视为脏数据丢弃
const QQ_COOKIE_RE = /(?:^|;\s*)(?:qm_keyst|qqmusic_key|uin|p_uin)=/

let cached = '' // 最近一次成功拉到的 cookie（失败时继续沿用）
let expiresAt = 0 // 下次允许重新拉取的时间戳
let inflight = null
let lastError = ''
let updatedAt = 0 // 最近一次成功拉取的时间

function endpoints() {
  // 显式配置优先，支持逗号分隔的多源按序回退
  const configured = String(process.env.COOKIE_API_URL || '').trim()
  const list = (configured || DEFAULT_URL)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  if (configured) return list
  // 未显式配置时按出口网络排序：Vercel 运行时注入 VERCEL=1，出口在海外；
  // 其余（本地/VPS/国内容器）先打自定义域，避免 DNS 污染白等超时
  return process.env.VERCEL
    ? [WORKERS_URL, CUSTOM_URL]
    : [CUSTOM_URL, WORKERS_URL]
}

function endpoint() {
  return endpoints()[0] || DEFAULT_URL
}

/**
 * 同步读取当前可用的远程 cookie。
 * 供缓存键计算等同步场景使用；首次拉取完成前返回空串。
 *
 * @returns {string}
 */
function peek() {
  return cached
}

/**
 * 诊断快照：远程接口有没有拉到、最近一次错误是什么。
 * 线上排查「cookie 到底从哪来」时用（不含 cookie 明文）。
 *
 * @returns {{hasCookie: boolean, updatedAt: number, error: string, url: string}}
 */
function getStatus() {
  return {
    hasCookie: !!cached,
    updatedAt,
    error: lastError,
    url: endpoints().join(','),
  }
}

/**
 * 从响应体里取 cookie，兼容 { cookie } / { data: { cookie } } / 纯文本三种形态。
 *
 * @param {any} data
 * @returns {string}
 */
function normalize(data) {
  if (!data) return ''
  if (typeof data === 'string') return data.trim()
  if (typeof data !== 'object') return ''
  const raw = data.cookie || (data.data && data.data.cookie) || ''
  return typeof raw === 'string' ? raw.trim() : ''
}

function buildHeaders() {
  const headers = { Accept: 'application/json' }
  // 上游将来加鉴权时无需改代码，配 COOKIE_API_TOKEN 即可
  const token = String(process.env.COOKIE_API_TOKEN || '').trim()
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

async function fetchFrom(url) {
  const res = await axios.get(url, {
    headers: buildHeaders(),
    timeout: TIMEOUT,
    proxy: false,
    validateStatus: () => true,
  })
  if (res.status !== 200) {
    // 带上响应体片段：403 多半是 Cloudflare WAF/地区拦截，片段里能看出是
    // 「Attention Required / error code: 1020」还是业务层的 JSON 错误
    const raw =
      typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '')
    const snippet = raw.replace(/\s+/g, ' ').trim().slice(0, 120)
    throw new Error(`HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`)
  }

  const cookie = normalize(res.data)
  if (!cookie) throw new Error('响应里没有 cookie')
  if (res.data && res.data.success === false) {
    throw new Error(res.data.message || '上游返回 success=false')
  }
  if (!QQ_COOKIE_RE.test(cookie)) throw new Error('返回内容不是 QQ 音乐 cookie')
  return cookie
}

/**
 * 依次尝试所有源，返回第一个有效结果与它的地址。
 * 全部失败时抛出汇总错误（每个源一条），便于一眼看出被哪个源拦了。
 *
 * @returns {Promise<{cookie: string, url: string}>}
 */
async function fetchCookie() {
  const urls = endpoints()
  const errors = []
  for (const url of urls) {
    try {
      const cookie = await fetchFrom(url)
      return { cookie, url }
    } catch (e) {
      const host = url.replace(/^https?:\/\//, '').split('/')[0]
      errors.push(`${host}: ${(e && e.message) || e}`)
    }
  }
  throw new Error(errors.join(' | ') || '未配置 COOKIE_API_URL')
}

/**
 * 取远程 cookie（带缓存与并发合并）。永不抛错，失败时返回旧值或空串。
 *
 * @returns {Promise<string>}
 */
function get() {
  if (Date.now() < expiresAt) return Promise.resolve(cached)
  if (inflight) return inflight

  inflight = (async () => {
    try {
      const { cookie, url } = await fetchCookie()
      if (cookie !== cached) {
        logger.info(
          'remote cookie 已更新（来源: ' +
            url.replace(/^https?:\/\//, '').split('/')[0] +
            '）',
        )
      }
      cached = cookie
      expiresAt = Date.now() + OK_TTL
      updatedAt = Date.now()
      lastError = ''
      return cached
    } catch (e) {
      const msg = (e && e.message) || String(e)
      // 同一条错误只打一次，避免上游故障时刷屏
      if (msg !== lastError) {
        logger.warn('remote cookie 拉取失败:', msg, '— 回落到旧值/环境变量')
        lastError = msg
      }
      expiresAt = Date.now() + FAIL_TTL
      return cached
    } finally {
      inflight = null
    }
  })()

  return inflight
}

module.exports = { get, peek, getStatus }
