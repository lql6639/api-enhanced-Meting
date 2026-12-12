/**
 * /meting 进程内缓存
 *
 * 为什么需要：
 * server.js 为了让 Vercel CDN 的 s-maxage 生效，把 /meting 排除在 apicache 之外。
 * 代价是没有 CDN 的部署（本地开发、直连 VPS）每次请求都实时回源：
 * 普通元信息约 100ms，type=url 走自动解灰时要 2s 以上。
 *
 * 这里加一层服务端内存缓存，只减少回源次数，不改变响应头：
 *  - 只缓存 200 / 302，失败结果一律不缓存，避免把临时故障固化下来
 *  - 按 type 区分 TTL：直链会过期只能短暂缓存，封面/歌词可放长
 *  - 带 cookie 的请求按 cookie 摘要分桶，不同用户的 VIP 结果不会串味
 *  - 同一 key 的并发请求合并成一次回源（APlayer 首屏会同时发多个相同请求）
 */

const crypto = require('crypto')
const cookieSource = require('./cookieSource')

// 各 type 的缓存时长（秒）
const TTL_BY_TYPE = {
  // 直链带时效，缓存太久会返回已过期的地址；2 分钟足够覆盖一次播放期间的重复请求
  url: 120,
  // 封面地址稳定，但理论上会换图，取中间值
  pic: 3600,
  // 歌词基本不会变
  lrc: 3600,
  name: 600,
  artist: 600,
  // 歌曲/歌单的结构可能因版权调整变化
  song: 120,
  playlist: 120,
  // 搜索结果时效性最强
  search: 60,
}
const DEFAULT_TTL = 120

// 上限，防止长期运行堆积；超出后按写入顺序淘汰最早的
const MAX_ENTRIES = 1000
// 过期键清理间隔
const SWEEP_INTERVAL_MS = 5 * 60 * 1000

// key -> { expiresAt, value }
const store = new Map()
// key -> Promise，用于合并并发回源
const inflight = new Map()

// cookie 可能是对象或字符串。用摘要做分桶键，避免明文登录态驻留内存
const cookieDigest = (cookie) => {
  if (!cookie) return 'anon'
  const raw = typeof cookie === 'string' ? cookie : JSON.stringify(cookie)
  if (!raw) return 'anon'
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)
}

/**
 * 缓存键必须覆盖所有影响结果的参数，否则会把 A 的查询结果发给 B。
 * 版本前缀用于将来语义变更时一次性作废旧条目。
 *
 * 腾讯数据源还会回落到远程 cookie / 环境变量 TENCENT_COOKIE，切换账号后旧结果
 * 必须立即失效，因此把实际生效 cookie 的摘要也算进 key（否则换 cookie 后 TTL 内
 * 仍返回上一个账号的结果）。
 */
const buildKey = (query) =>
  [
    'meting-v1',
    query.server || 'netease',
    query.type || '',
    query.id || '',
    query.br == null ? '' : query.br,
    query.cover == null ? '' : query.cover,
    query.size == null ? '' : query.size,
    query.limit == null ? '' : query.limit,
    query.page == null ? '' : query.page,
    query.search_type == null ? '' : query.search_type,
    cookieDigest(query.cookie),
    String(query.server || '').toLowerCase() === 'tencent'
      ? cookieDigest(cookieSource.peek() || process.env.TENCENT_COOKIE)
      : '',
  ].join('|')

/**
 * 只缓存真正有内容的结果。
 * 上游风控或查不到歌时也会回 200（空字符串 / 空数组），这种结果一旦缓存住，
 * 会在 TTL 内一直返回空，所以一律不缓存。
 */
const isCacheable = (result) => {
  if (!result) return false
  if (result.status === 302) return !!result.redirectUrl
  if (result.status !== 200) return false

  const body = result.body
  if (body == null || body === '') return false
  if (typeof body === 'string') {
    const trimmed = body.trim()
    if (trimmed === '' || trimmed === '[]' || trimmed === '{}') return false
  }
  return true
}

const get = (key) => {
  const hit = store.get(key)
  if (!hit) return undefined
  if (hit.expiresAt <= Date.now()) {
    store.delete(key)
    return undefined
  }
  // 命中后重新插入，让 Map 的写入顺序近似 LRU
  store.delete(key)
  store.set(key, hit)
  return hit.value
}

const set = (key, value, ttlSeconds) => {
  if (store.size >= MAX_ENTRIES) {
    // Map 迭代顺序即写入顺序，删最早的
    const oldest = store.keys().next()
    if (!oldest.done) store.delete(oldest.value)
  }
  store.set(key, { expiresAt: Date.now() + ttlSeconds * 1000, value })
}

const sweep = () => {
  const now = Date.now()
  for (const [key, hit] of store) {
    if (hit.expiresAt <= now) store.delete(key)
  }
}

// unref：不要因为清理定时器让进程无法退出（测试/CLI 场景会卡住）
const sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS)
if (sweepTimer.unref) sweepTimer.unref()

/**
 * 包一层缓存执行。
 *
 * @param {object} query 原始 query（用于构造缓存键）
 * @param {() => Promise<object>} compute 真正执行 meting 逻辑
 * @returns {Promise<object>} meting 结果
 */
async function withMetingCache(query, compute) {
  // 缺 type/id 只是跳转文档页，没有缓存价值
  if (!query || !query.type || !query.id) return compute()

  const key = buildKey(query)
  const cached = get(key)
  if (cached) return cached

  // 同一 key 已有请求在飞：复用那个 Promise，不再重复回源
  const running = inflight.get(key)
  if (running) return running

  const task = (async () => {
    const result = await compute()
    if (isCacheable(result)) {
      const ttl = TTL_BY_TYPE[query.type] || DEFAULT_TTL
      set(key, result, ttl)
    }
    return result
  })()

  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}

// 供测试使用
function _reset() {
  store.clear()
  inflight.clear()
}

module.exports = { withMetingCache, _reset, TTL_BY_TYPE, MAX_ENTRIES }
