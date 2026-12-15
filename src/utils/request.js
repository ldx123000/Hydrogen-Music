import axios from "axios";
import { mergeCookieStrings, parseCookieString } from '../shared/cookies.mjs'
import { createNcmAdapter } from '../shared/ncmAdapter.mjs'
import { getCookie, isLogin } from '../utils/authority'
import pinia from "../store/pinia";
import { useLibraryStore } from '../store/libraryStore'
import { useUserStore } from '../store/userStore'
import { clearAccountScopedState } from './accountState'
import { noticeOpen } from './dialog'

const request = axios.create({
  adapter: createNcmAdapter(axios),
  baseURL: 'http://localhost:36530',
  withCredentials: true,
  timeout: 10000,
});
const AUTH_COOKIE_KEYS = ['MUSIC_U', 'MUSIC_A_T', 'MUSIC_R_T', '__csrf']
const NCM_API_READY_TIMEOUT_MS = 10000
let ncmApiReadyPromise = null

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

  ncmApiReadyPromise = waitWithTimeout(windowApi.whenNcmApiReady(), NCM_API_READY_TIMEOUT_MS)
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

function buildAuthCookieString() {
  return AUTH_COOKIE_KEYS
    .map((key) => {
      const value = getCookie(key)
      return value ? `${key}=${value}` : ''
    })
    .filter(Boolean)
    .join('; ')
}

// 防抖：避免同一时间多次触发自动退出
let autoLoggingOut = false;
function triggerAutoLogout(reason) {
  if (autoLoggingOut) return;
  autoLoggingOut = true;

  void clearAccountScopedState({ clearSessionCookies: true }).finally(() => {
    // 轻微延迟后允许再次触发，避免请求风暴导致的重复提示
    setTimeout(() => { autoLoggingOut = false; }, 1500);
  })

  const userStore = useUserStore(pinia);
  userStore.appOptionShow = false;

  const message = reason || '登录状态已失效，已自动退出，请重新登录';
  noticeOpen(message, 3);
}

// 匿名请求或旧账号的迟到响应不能清除当前账号。
function shouldTriggerAutoLogout(config) {
  const requestCookie = parseCookieString(config?.params?.cookie).get('MUSIC_U')
  return Boolean(requestCookie && requestCookie === getCookie('MUSIC_U'))
}

// 请求拦截器
request.interceptors.request.use(async function (config) {
  await ensureNcmApiReady()
  config.params = config.params || {}
  config.headers = config.headers || {}

  if (config.url != '/login/qr/check') {
    const authCookieString = isLogin() ? buildAuthCookieString() : ''
    const mergedCookieString = mergeCookieStrings(authCookieString, config.params.cookie)
    if (mergedCookieString) config.params.cookie = mergedCookieString
  }
  if (useLibraryStore(pinia).needTimestamp.includes(config.url)) {
    config.params.timestamp = Date.now()
  }

  // 在发送请求之前做些什么
  return config;
}, function (error) {
  // 对请求错误做些什么
  noticeOpen("发起请求错误", 2)
  return Promise.reject(error);
});

function isAuthApi(url) {
  return url.startsWith('/login') || url.startsWith('/captcha/') || url === '/logout'
}

// 响应拦截器
request.interceptors.response.use(function (response) {
  const url = response?.config?.url || ''
  const data = response?.data

  // 跳过登录/登出相关接口的自动判断
  if (!isAuthApi(url) && data && typeof data === 'object') {
    const code = data.code
    const text = data.msg || data.message || ''
    // NCM 未登录常见返回：code=301 或者 message/msgs 提示需要登录
    if ((code === 301 || /需要登录|请先登录|not\s*login|invalid\s*session/i.test(text || ''))
      && shouldTriggerAutoLogout(response?.config)) {
      triggerAutoLogout('登录状态已失效，已自动退出');
    }
  }
  return data
}, function (error) {
  const url = error?.config?.url || ''
  const status = error?.response?.status
  const msg = error?.response?.data?.message || error?.response?.data?.msg
  const code = error?.response?.data?.code

  // 若后端以HTTP身份错误返回，直接触发自动登出
  if (!isAuthApi(url) && (status === 401 || status === 403) && shouldTriggerAutoLogout(error?.config)) {
    triggerAutoLogout('登录已过期，请重新登录');
  } else if (!isAuthApi(url)) {
    // 后端也可能以200以外的状态携带业务code
    const text = error?.response?.data?.msg || error?.response?.data?.message || ''
    if ((code === 301 || /需要登录|请先登录|not\s*login|invalid\s*session/i.test(text || ''))
      && shouldTriggerAutoLogout(error?.config)) {
      triggerAutoLogout('登录状态已失效，已自动退出');
    }
  }

  // 对 /like 与 /playlist/tracks 的错误不进行全局提示，这些操作由调用方负责降级与提示
  const suppressGlobalNotice = url === '/like'
    || url === '/playlist/tracks'
    || error?.config?.suppressGlobalNotice === true
  if (!suppressGlobalNotice) {
    if (msg) noticeOpen(`请求错误：${msg}`, 2)
    else if (status) noticeOpen(`请求错误 (${status})`, 2)
    else noticeOpen('请求错误', 2)
  }
  return Promise.reject(error);
});

export default request;
