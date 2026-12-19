import axios from 'axios'
import { mergeCookieStrings, parseCookieString } from '../shared/cookies.mjs'
import { createNcmAdapter } from '../shared/ncmAdapter.mjs'
import { buildAuthCookieString, getCookie, isLogin } from './authority'
import { needsTimestamp } from './cacheInvalidation'

const webApiBase = globalThis.windowApi?.ncmApiBase
const request = axios.create({
  adapter: createNcmAdapter(axios),
  baseURL: webApiBase || 'http://localhost:36530',
  withCredentials: true,
  timeout: 10000,
})

const NCM_API_READY_TIMEOUT_MS = 10000
const AUTH_EXPIRED_MESSAGE_PATTERN = /需要登录|请先登录|not\s*login|invalid\s*session/i

let ncmApiReadyPromise = null
let onAuthExpiredHandler = null
let onNoticeHandler = null

export function registerRequestHandlers({ onAuthExpired, onNotice } = {}) {
  if (typeof onAuthExpired === 'function') onAuthExpiredHandler = onAuthExpired
  if (typeof onNotice === 'function') onNoticeHandler = onNotice
}

function notifyRequest(message, duration = 2) {
  onNoticeHandler?.(message, duration)
}

function waitWithTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('ncm-api-ready-timeout'))
    }, timeoutMs)

    Promise.resolve(promise)
      .then((value) => {
        clearTimeout(timer)
        resolve(value)
      })
      .catch((error) => {
        clearTimeout(timer)
        reject(error)
      })
  })
}

function ensureNcmApiReady() {
  if (ncmApiReadyPromise) return ncmApiReadyPromise

  if (typeof windowApi === 'undefined' || typeof windowApi.whenNcmApiReady !== 'function') {
    ncmApiReadyPromise = Promise.resolve({ ready: true, skipped: true })
    return ncmApiReadyPromise
  }

  // Android 的内嵌服务自行探测端口并控制冷启动超时。
  const ready = windowApi.whenNcmApiReady()
  ncmApiReadyPromise = (webApiBase ? ready : waitWithTimeout(ready, NCM_API_READY_TIMEOUT_MS))
    .then(payload => payload && typeof payload === 'object' ? payload : { ready: true })
    .catch((error) => ({
      ready: false,
      error: error && error.message ? error.message : 'ncm-api-ready-failed',
    }))
    .then((readyState) => {
      if (!readyState || !readyState.ready) {
        ncmApiReadyPromise = null
      }
      return readyState
    })

  return ncmApiReadyPromise
}

// 防抖：避免同一时间多次触发自动退出
let autoLoggingOut = false
function triggerAutoLogout(reason) {
  if (autoLoggingOut) return
  autoLoggingOut = true

  Promise.resolve(onAuthExpiredHandler?.(reason)).finally(() => {
    // 轻微延迟后允许再次触发，避免请求风暴导致的重复提示
    setTimeout(() => { autoLoggingOut = false }, 1500)
  })

  notifyRequest(reason || '登录状态已失效，已自动退出，请重新登录', 3)
}

// 匿名请求或旧账号的迟到响应不能清除当前账号。
function shouldTriggerAutoLogout(config) {
  const requestCookie = parseCookieString(config?.params?.cookie).get('MUSIC_U')
  return Boolean(requestCookie && requestCookie === getCookie('MUSIC_U'))
}

function isAuthApi(url) {
  return url.startsWith('/login') || url.startsWith('/captcha/') || url === '/logout'
}

request.interceptors.request.use(async function (config) {
  const ready = await ensureNcmApiReady()
  if (webApiBase && !ready.ready) {
    throw new axios.AxiosError(ready.error, 'ERR_NCM_NOT_READY', config)
  }
  config.params = config.params || {}
  config.headers = config.headers || {}

  if (config.url !== '/login/qr/check') {
    const authCookieString = isLogin() ? buildAuthCookieString() : ''
    const mergedCookieString = mergeCookieStrings(authCookieString, config.params.cookie)
    if (mergedCookieString) config.params.cookie = mergedCookieString
  }
  if (needsTimestamp(config.url)) {
    config.params.timestamp = Date.now()
  }

  return config
}, function (error) {
  notifyRequest('发起请求错误', 2)
  return Promise.reject(error)
})

request.interceptors.response.use(function (response) {
  const url = response?.config?.url || ''
  const data = response?.data

  if (!isAuthApi(url) && data && typeof data === 'object') {
    const code = data.code
    const text = data.msg || data.message || ''
    if ((code === 301 || AUTH_EXPIRED_MESSAGE_PATTERN.test(text))
      && shouldTriggerAutoLogout(response?.config)) {
      triggerAutoLogout('登录状态已失效，已自动退出')
    }
  }
  return data
}, function (error) {
  if (axios.isCancel(error)) return Promise.reject(error)
  const url = error?.config?.url || ''
  const status = error?.response?.status
  const msg = error?.response?.data?.message || error?.response?.data?.msg
  const code = error?.response?.data?.code

  if (!isAuthApi(url) && (status === 401 || status === 403) && shouldTriggerAutoLogout(error?.config)) {
    triggerAutoLogout('登录已过期，请重新登录')
  } else if (!isAuthApi(url)) {
    const text = error?.response?.data?.msg || error?.response?.data?.message || ''
    if ((code === 301 || AUTH_EXPIRED_MESSAGE_PATTERN.test(text))
      && shouldTriggerAutoLogout(error?.config)) {
      triggerAutoLogout('登录状态已失效，已自动退出')
    }
  }

  // 对 /like 与 /playlist/tracks 的错误不进行全局提示，这些操作由调用方负责降级与提示
  const suppressGlobalNotice = url === '/like'
    || url === '/playlist/tracks'
    || error?.config?.suppressGlobalNotice === true
  if (!suppressGlobalNotice) {
    if (error?.code === 'ERR_NCM_NOT_READY') notifyRequest(error.message, 3)
    else if (msg) notifyRequest(`请求错误：${msg}`, 2)
    else if (status) notifyRequest(`请求错误 (${status})`, 2)
    else notifyRequest('请求错误', 2)
  }
  return Promise.reject(error)
})

export default request
