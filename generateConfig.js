/**
 * 启动期配置刷新：匿名 token、xeapi 公钥、neapi 密钥。
 *
 * 这三件事都要请求网易云（中国大陆），对 Vercel 等海外部署属于跨境访问：
 * 原来串行且 timeout=0（axios 不设超时），任意一步挂住就会一直等到 TCP 层
 * 超时，实测把冷启动拖到 66 秒（Server-Timing: boot=66075）。
 *
 * 现在改为：
 *  - 三步并行（xeapi 依赖匿名注册写入的 deviceId，串在它之后）
 *  - 每步 3s 超时，整体 4s 预算
 *  - 超时/失败一律不阻塞启动：拿不到的项退化为旧文件或空值，
 *    对应能力在首次真正用到时再失败一次，远好过整站起不来
 */

const fs = require('fs')
const path = require('path')
const { register_anonimous } = require('./main')
const { cookieToJson, generateRandomChineseIP } = require('./util/index')
const { getXeapiPublicKey } = require('./util/xeapiKey')
const { loadNeapiKey } = require('./util/neapiKey')
const registerNeapikey = require('./module/register_neapikey')
const logger = require('./util/logger')
const tmpPath = require('os').tmpdir()

const STEP_TIMEOUT = 3000
const TOTAL_BUDGET = 4000

// 超时哨兵：resolve(null) 表示预算耗尽，还没拿到任何结果
const budgetTimer = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    // 不因为这个定时器把进程挂住（本地 CLI 场景）
    if (typeof timer.unref === 'function') timer.unref()
  })

async function generateConfig() {
  global.cnIp = generateRandomChineseIP()

  const anonTask = (async () => {
    const res = await register_anonimous({ timeout: STEP_TIMEOUT })
    const cookie = res && res.body && res.body.cookie
    if (cookie) {
      const cookieObj = cookieToJson(cookie)
      fs.writeFileSync(
        path.resolve(tmpPath, 'anonymous_token'),
        cookieObj.MUSIC_A,
        'utf-8',
      )
    }
    return 'anonymous_token'
  })()

  // xeapi 公钥依赖匿名注册写入的 global.deviceId，必须排在它之后；
  // 匿名注册失败时也继续尝试（deviceId 为空即视为这一项失败）
  const xeapiTask = anonTask
    .catch(() => null)
    .then(async () => {
      let currentPublicKey = {}
      try {
        currentPublicKey = JSON.parse(
          fs.readFileSync(path.resolve(tmpPath, 'xeapi_public_key'), 'utf-8'),
        )
      } catch (_) {}
      const publicKey = await getXeapiPublicKey(
        currentPublicKey,
        global.deviceId,
        STEP_TIMEOUT,
      )
      fs.writeFileSync(
        path.resolve(tmpPath, 'xeapi_public_key'),
        JSON.stringify(publicKey),
        'utf-8',
      )
      return 'xeapi_public_key'
    })

  const neapiTask = (async () => {
    const current = loadNeapiKey()
    await registerNeapikey(
      {
        version: current ? current.version : 0,
        behavior: current ? 'update' : 'open',
        timeout: STEP_TIMEOUT,
      },
      null,
    )
    return 'neapi_key'
  })()

  const named = [
    ['anonymous_token', anonTask],
    ['xeapi_public_key', xeapiTask],
    ['neapi_key', neapiTask],
  ]
  const settled = Promise.all(
    named.map(([name, task]) =>
      task.then(
        () => ({ name, ok: true }),
        (e) => ({ name, ok: false, error: (e && e.message) || String(e) }),
      ),
    ),
  )

  const results = await Promise.race([settled, budgetTimer(TOTAL_BUDGET)])
  if (!results) {
    logger.warn(
      `generateConfig 超过 ${TOTAL_BUDGET}ms 未完成，先启动服务（缺失项在首次用到时再降级）`,
    )
    return
  }

  const failed = results.filter((r) => !r.ok)
  if (failed.length) {
    logger.warn(
      'generateConfig 部分失败：' +
        failed.map((f) => `${f.name}: ${f.error}`).join('; '),
    )
  }
}

module.exports = generateConfig
