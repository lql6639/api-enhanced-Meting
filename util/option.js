const { getCookieHeader, hasCookie } = require('./index')

const createOption = (query, crypto = '', checkToken = false) => {
  const headerCookie = getCookieHeader(query.headers)

  return {
    crypto: query.crypto || crypto || '',
    cookie: hasCookie(query.cookie)
      ? query.cookie
      : hasCookie(headerCookie)
        ? headerCookie
        : // 登录类路由（server.js 传 _skipEnvCookie）永不回落 NETEASE_COOKIE，
          // 否则会把配置的登录态写进陌生人拿到的响应（如 /login/refresh 的 MUSIC_U）
          query._skipEnvCookie
          ? ''
          : process.env.NETEASE_COOKIE,
    ua: query.ua || '',
    proxy: query.proxy,
    realIP: query.realIP,
    randomCNIP:
      process.env.ENABLE_RANDOM_CN_IP === 'true'
        ? !['false', false].includes(query.randomCNIP)
        : ['true', true].includes(query.randomCNIP),
    e_r: query.e_r || undefined,
    domain: query.domain || '',
    checkToken: query.checkToken || checkToken,
    headers: query.headers || {},
    timeout: query.timeout || 0,
  }
}
module.exports = createOption
