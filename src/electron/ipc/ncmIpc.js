const { mergeCookieStrings, parseCookieString } = require('../../shared/cookies.mjs')
const {
    isHttpUrl, normalizeHttpMethod, normalizePlainObject, normalizeResponseType, normalizeTimeout, parseUrlSafely,
} = require('../ipcHelpers')
const {
    normalizeRequestHeaders, getAxiosErrorMessage, requestWithTransientRetry, trustedResourceRetryDelays,
} = require('../network')

const allowedNcmApiHosts = new Set(['localhost', '127.0.0.1'])
const NCM_API_COOKIE_URLS = Object.freeze(['http://localhost:36530', 'http://127.0.0.1:36530'])
const ncmApiCookieUrls = NCM_API_COOKIE_URLS
const timeoutNetworkErrorCodes = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT'])
const ncmApiRetryDelays = Object.freeze([300, 900])
const ncmClientLogEndpoint = 'https://clientlogusf.music.163.com/weapi/feedback/weblog'
const ncmOfficialReferer = 'https://music.163.com/'
const ncmWebUserAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0'
const allowedNcmClientLogActions = new Set(['startplay', 'play'])

const isAllowedNcmApiUrl = urlObj => {
    if (!isHttpUrl(urlObj)) return false
    if (!allowedNcmApiHosts.has(urlObj.hostname)) return false
    return String(urlObj.port || '') === '36530'
}

const buildNcmApiErrorResponse = error => {
    const statusFromResponse = Number(error?.response?.status)
    if (statusFromResponse) {
        return {
            status: statusFromResponse,
            statusText: error?.response?.statusText || '',
            data: error?.response?.data || { code: statusFromResponse, msg: getAxiosErrorMessage(error) || 'ncm-api-request-failed' },
            headers: error?.response?.headers || {},
        }
    }

    const message = getAxiosErrorMessage(error) || 'ncm-api-request-failed'
    const isTimeout = timeoutNetworkErrorCodes.has(error?.code) || /timeout|timed\s*out|etimedout|econnaborted/i.test(message)
    const status = isTimeout ? 504 : 502

    return {
        status,
        statusText: isTimeout ? 'Gateway Timeout' : 'Bad Gateway',
        data: {
            code: status,
            msg: message,
            ...(error?.code ? { errorCode: error.code } : {}),
        },
        headers: {},
    }
}

const normalizeNcmClientLogs = logs => {
    if (!Array.isArray(logs)) return []

    return logs.slice(0, 8).map(log => {
        const action = typeof log?.action === 'string' ? log.action.trim() : ''
        const json = log?.json && typeof log.json === 'object' && !Array.isArray(log.json) ? log.json : null
        if (!allowedNcmClientLogActions.has(action) || !json) return null
        return { action, json }
    }).filter(Boolean)
}

const buildNcmClientLogPayload = (logs, csrfToken = '') => {
    const ncmCrypto = require('@neteasecloudmusicapienhanced/api/util/crypto.js')
    return ncmCrypto.weapi({
        logs: JSON.stringify(logs),
        csrf_token: csrfToken || '',
    })
}

const buildNcmClientLogUrl = csrfToken => {
    const suffix = csrfToken ? `?csrf_token=${encodeURIComponent(csrfToken)}` : ''
    return `${ncmClientLogEndpoint}${suffix}`
}

const parseSetCookieHeader = rawCookie => {
    const cookieText = String(rawCookie || '').trim()
    if (!cookieText) return null

    const segments = cookieText.split(';').map(segment => segment.trim()).filter(Boolean)
    if (segments.length === 0) return null

    const separatorIndex = segments[0].indexOf('=')
    if (separatorIndex <= 0) return null

    const parsedCookie = {
        name: segments[0].slice(0, separatorIndex).trim(),
        value: segments[0].slice(separatorIndex + 1),
        path: '/',
        domain: undefined,
        secure: false,
        httpOnly: false,
        sameSite: undefined,
        expirationDate: undefined,
        shouldRemove: false,
    }

    if (!parsedCookie.name) return null

    segments.slice(1).forEach(segment => {
        const attrIndex = segment.indexOf('=')
        const rawKey = attrIndex === -1 ? segment : segment.slice(0, attrIndex)
        const rawValue = attrIndex === -1 ? '' : segment.slice(attrIndex + 1)
        const key = rawKey.trim().toLowerCase()
        const value = rawValue.trim()

        if (key === 'path' && value) {
            parsedCookie.path = value
            return
        }
        if (key === 'domain' && value) {
            parsedCookie.domain = value
            return
        }
        if (key === 'secure') {
            parsedCookie.secure = true
            return
        }
        if (key === 'httponly') {
            parsedCookie.httpOnly = true
            return
        }
        if (key === 'samesite') {
            if (/^strict$/i.test(value)) parsedCookie.sameSite = 'strict'
            else if (/^lax$/i.test(value)) parsedCookie.sameSite = 'lax'
            else if (/^none$/i.test(value)) parsedCookie.sameSite = 'no_restriction'
            return
        }
        if (key === 'max-age') {
            const maxAge = Number.parseInt(value, 10)
            if (!Number.isFinite(maxAge)) return
            if (maxAge <= 0) {
                parsedCookie.shouldRemove = true
                return
            }
            parsedCookie.expirationDate = Math.floor(Date.now() / 1000) + maxAge
            return
        }
        if (key === 'expires') {
            const expiresAt = Date.parse(value)
            if (!Number.isFinite(expiresAt)) return
            if (expiresAt <= Date.now()) {
                parsedCookie.shouldRemove = true
                return
            }
            parsedCookie.expirationDate = Math.floor(expiresAt / 1000)
        }
    })

    if (parsedCookie.sameSite === 'no_restriction' && !parsedCookie.secure) {
        parsedCookie.sameSite = undefined
    }

    return parsedCookie
}

function getHeaderCaseInsensitive(headers, targetLower) {
    let found = ''
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === targetLower) {
            if (!found) found = headers[key]
            delete headers[key]
        }
    }
    return found
}

function registerNcmIpc({ ipcMain, win, getWindow, getSession, waitForNcmApiReady }) {
    const resolveSession = () => {
        if (typeof getSession === 'function') return getSession()
        const activeWin = typeof getWindow === 'function' ? getWindow() : win
        return activeWin?.webContents?.session || null
    }
    let sessionCookieRead = null
    async function readNcmApiSessionCookieString() {
        const cookies = resolveSession()?.cookies
        if (!cookies) return ''
        const sources = await Promise.all(ncmApiCookieUrls.map(async url => {
            try {
                return await cookies.get({ url })
            } catch (error) {
                console.warn('读取本地音乐服务会话失败:', error.message)
                return []
            }
        }))
        const values = new Map()
        for (const source of sources) {
            for (const { name, value } of source) {
                if (name && value != null) values.set(name, value)
            }
        }
        return Array.from(values, ([name, value]) => `${name}=${value}`).join('; ')
    }

    // 并发请求共享同一次 Cookie 读取，不保留结果，登录和切换账号仍会立即生效。
    async function getNcmApiSessionCookieString() {
        if (sessionCookieRead) return sessionCookieRead
        sessionCookieRead = readNcmApiSessionCookieString().finally(() => {
            sessionCookieRead = null
        })
        return sessionCookieRead
    }

    async function clearNcmApiCookies() {
        const cookies = resolveSession()?.cookies
        if (!cookies) return false

        for (const url of ncmApiCookieUrls) {
            try {
                const list = await cookies.get({ url })
                await Promise.all(list.map(({ name }) => cookies.remove(url, name)))
            } catch (_) {
                // ignore cookie cleanup failures for this origin
            }
        }
        return true
    }

    const syncNcmApiResponseCookies = async (urlObj, headers = {}) => {
        const browserSession = resolveSession()
        if (!browserSession?.cookies || !urlObj) return

        const rawSetCookie = headers['set-cookie'] || headers['Set-Cookie']
        const cookieList = Array.isArray(rawSetCookie)
            ? rawSetCookie
            : rawSetCookie
                ? [rawSetCookie]
                : []

        for (const rawCookie of cookieList) {
            const parsedCookie = parseSetCookieHeader(rawCookie)
            if (!parsedCookie) continue

            try {
                if (parsedCookie.shouldRemove) {
                    const removeUrls = new Set([urlObj.toString(), ...ncmApiCookieUrls])
                    for (const removeUrl of removeUrls) {
                        await browserSession.cookies.remove(removeUrl, parsedCookie.name).catch(() => {})
                    }
                    continue
                }

                const cookieDetails = {
                    url: urlObj.toString(),
                    name: parsedCookie.name,
                    value: parsedCookie.value,
                    path: parsedCookie.path || '/',
                    secure: !!parsedCookie.secure,
                    httpOnly: !!parsedCookie.httpOnly,
                }
                if (parsedCookie.domain) cookieDetails.domain = parsedCookie.domain
                if (parsedCookie.sameSite) cookieDetails.sameSite = parsedCookie.sameSite
                if (Number.isFinite(parsedCookie.expirationDate)) cookieDetails.expirationDate = parsedCookie.expirationDate
                await browserSession.cookies.set(cookieDetails)
            } catch (_) {}
        }
    }

    if (typeof waitForNcmApiReady === 'function') {
        ipcMain.removeHandler('ncm-api-ready-state')
        ipcMain.handle('ncm-api-ready-state', () => waitForNcmApiReady())
    }
    ipcMain.removeHandler('ncm-api-cookie-clear')
    ipcMain.handle('ncm-api-cookie-clear', () => clearNcmApiCookies())

    ipcMain.removeHandler('ncm-api-request')
    ipcMain.handle('ncm-api-request', async (e, request = {}) => {
        const parsedUrl = parseUrlSafely(request.url)
        const method = normalizeHttpMethod(request.method)
        if (!isAllowedNcmApiUrl(parsedUrl) || !method) {
            throw new Error('unsupported-ncm-api-request')
        }

        const normalizedParams = normalizePlainObject(request.params)
        const normalizedHeaders = normalizeRequestHeaders(request.headers)
        const sessionCookieString = await getNcmApiSessionCookieString()
        const mergedParamCookie = mergeCookieStrings(sessionCookieString, normalizedParams.cookie)
        if (mergedParamCookie) normalizedParams.cookie = mergedParamCookie

        const headerCookieSource = getHeaderCaseInsensitive(normalizedHeaders, 'cookie')
        const mergedHeaderCookie = mergeCookieStrings(sessionCookieString, headerCookieSource)
        if (mergedHeaderCookie) normalizedHeaders.Cookie = mergedHeaderCookie

        try {
            const response = await requestWithTransientRetry({
                url: parsedUrl.toString(),
                method,
                params: normalizedParams,
                data: request.data,
                headers: normalizedHeaders,
                timeout: normalizeTimeout(request.timeout),
                responseType: normalizeResponseType(request.responseType),
                validateStatus: () => true,
            }, method === 'get' ? ncmApiRetryDelays : [])

            await syncNcmApiResponseCookies(parsedUrl, response.headers || {})

            return {
                status: response.status,
                statusText: response.statusText || '',
                data: response.data,
                headers: response.headers || {},
            }
        } catch (error) {
            return buildNcmApiErrorResponse(error)
        }
    })
    ipcMain.removeHandler('ncm-client-log-submit')
    ipcMain.handle('ncm-client-log-submit', async (_event, request = {}) => {
        const logs = normalizeNcmClientLogs(request?.logs)
        if (logs.length === 0) {
            return {
                status: 400,
                statusText: 'Bad Request',
                data: { code: 400, msg: 'empty-ncm-client-log' },
                headers: {},
            }
        }

        const sessionCookieString = await getNcmApiSessionCookieString()
        const requestCookieString = typeof request?.cookie === 'string' ? request.cookie : ''
        const cookieString = mergeCookieStrings(sessionCookieString, requestCookieString)
        const cookieMap = parseCookieString(cookieString)
        if (!cookieString || !cookieMap.has('MUSIC_U')) {
            return {
                status: 401,
                statusText: 'Unauthorized',
                data: { code: 401, msg: 'ncm-login-cookie-required' },
                headers: {},
            }
        }

        const csrfToken = cookieMap.get('__csrf') || ''
        const timeout = normalizeTimeout(request?.timeout || 8000)

        try {
            const encryptedPayload = buildNcmClientLogPayload(logs, csrfToken)
            const response = await requestWithTransientRetry({
                url: buildNcmClientLogUrl(csrfToken),
                method: 'post',
                data: new URLSearchParams(encryptedPayload).toString(),
                headers: {
                    Cookie: cookieString,
                    Origin: ncmOfficialReferer.replace(/\/$/, ''),
                    Referer: ncmOfficialReferer,
                    'User-Agent': ncmWebUserAgent,
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                timeout,
                responseType: normalizeResponseType(request?.responseType),
                validateStatus: () => true,
            }, trustedResourceRetryDelays)

            return {
                status: response.status,
                statusText: response.statusText || '',
                data: response.data,
                headers: response.headers || {},
            }
        } catch (error) {
            return buildNcmApiErrorResponse(error)
        }
    })
}

module.exports = {
    NCM_API_COOKIE_URLS,
    parseSetCookieHeader,
    registerNcmIpc,
}
