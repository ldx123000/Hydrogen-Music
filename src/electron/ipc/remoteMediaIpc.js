const { parseBuffer } = require('music-metadata')
const { decorateBiliQrPollResponse } = require('../biliLoginCookies')
const {
    isHttpUrl, isPrivateNetworkHost, normalizeHttpMethod, normalizePlainObject,
    normalizeResponseType, normalizeTimeout, parseUrlSafely,
} = require('../ipcHelpers')
const {
    normalizeRequestHeaders, requestWithTransientRetry, trustedBiliResourceHeaderNames, trustedResourceRetryDelays,
} = require('../network')

const trustedExternalFetchHosts = new Set([
    'passport.bilibili.com',
    'api.bilibili.com',
    'monster-siren.hypergryph.com',
    'web.hycdn.cn',
])
const trustedResourceHeaderNames = new Set(['accept', 'accept-language', 'content-type', 'referer', 'user-agent'])
const audioMetadataHeaderNames = new Set([...trustedResourceHeaderNames, 'range'])
const remoteAudioMetadataMaxBytes = 1024 * 1024
const remoteAudioMetadataMaxContentLength = remoteAudioMetadataMaxBytes * 2
const remoteAudioMetadataTimeoutMs = 8000
const trustedResourceErrorMarker = '__hydrogenMusicTrustedResourceError'

const isTrustedExternalFetchUrl = urlObj => !!(urlObj && urlObj.protocol === 'https:' && trustedExternalFetchHosts.has(urlObj.hostname))
const isSafeRemoteAudioMetadataUrl = urlObj => !!(isHttpUrl(urlObj) && !isPrivateNetworkHost(urlObj.hostname))
const isTrustedAudioFetchUrl = urlObj => {
    if (!isHttpUrl(urlObj)) return false
    const hostname = urlObj.hostname || ''
    if (trustedExternalFetchHosts.has(hostname)) return true
    return hostname === 'music.126.net'
        || hostname.endsWith('.music.126.net')
        || hostname === 'vod.126.net'
        || hostname.endsWith('.vod.126.net')
}

const formatTrustedResourceErrorMessage = (error, url) => {
    const status = error?.response?.status
    const statusText = error?.response?.statusText
    const code = error?.code
    const messageParts = ['trusted-resource-request-failed']

    if (status) messageParts.push(`status=${status}`)
    if (statusText) messageParts.push(`statusText=${statusText}`)
    if (code) messageParts.push(`code=${code}`)
    if (url) messageParts.push(`url=${url}`)

    return messageParts.join(' ')
}

const buildTrustedResourceError = (error, url) => new Error(formatTrustedResourceErrorMessage(error, url))

const buildTrustedResourceErrorPayload = (error, url) => {
    const status = error?.response?.status
    const statusText = error?.response?.statusText
    const code = error?.code

    return {
        [trustedResourceErrorMarker]: true,
        message: formatTrustedResourceErrorMessage(error, url),
        ...(status ? { status } : {}),
        ...(statusText ? { statusText } : {}),
        ...(code ? { code } : {}),
    }
}

const normalizePositiveNumber = value => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

const normalizeContentType = value => String(value || '').split(';')[0].trim().toLowerCase()

const parseContentLength = value => {
    const parsed = Number.parseInt(String(value || ''), 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

const parseContentRangeTotalSize = value => {
    const matched = String(value || '').match(/\/(\d+)\s*$/)
    if (!matched) return 0
    return parseContentLength(matched[1])
}

const getRemoteAudioSize = headers => {
    if (!headers || typeof headers !== 'object') return 0
    return parseContentRangeTotalSize(headers['content-range']) || parseContentLength(headers['content-length'])
}

const inferAudioTypeFromMime = mimeType => {
    const normalizedMime = normalizeContentType(mimeType)
    if (normalizedMime === 'audio/mpeg' || normalizedMime === 'audio/mp3') return 'mp3'
    if (normalizedMime === 'audio/flac' || normalizedMime === 'audio/x-flac') return 'flac'
    if (normalizedMime === 'audio/wav' || normalizedMime === 'audio/x-wav' || normalizedMime === 'audio/wave') return 'wav'
    if (normalizedMime === 'audio/ogg') return 'ogg'
    if (normalizedMime === 'audio/aac') return 'aac'
    if (normalizedMime === 'audio/mp4' || normalizedMime === 'audio/x-m4a') return 'm4a'
    return ''
}

const inferAudioTypeFromUrl = url => {
    try {
        const pathname = new URL(url).pathname || ''
        const matched = pathname.match(/\.([a-z0-9]+)$/i)
        return matched?.[1]?.toLowerCase() || ''
    } catch (_) {
        const matched = String(url || '').match(/\.([a-z0-9]+)(?:\?|#|$)/i)
        return matched?.[1]?.toLowerCase() || ''
    }
}

const buildRemoteAudioMetadata = (metadata, headers, url) => {
    const format = metadata?.format || {}
    const sampleRate = normalizePositiveNumber(format.sampleRate)
    const bitrate = normalizePositiveNumber(format.bitrate)
    const bitsPerSample = normalizePositiveNumber(format.bitsPerSample)
    const duration = normalizePositiveNumber(format.duration)
    const mimeType = normalizeContentType(headers?.['content-type'])
    const type = inferAudioTypeFromMime(mimeType) || inferAudioTypeFromUrl(url)

    return {
        sampleRate: sampleRate ? Math.round(sampleRate) : 0,
        bitrate: bitrate ? Math.round(bitrate) : 0,
        bitsPerSample: bitsPerSample ? Math.round(bitsPerSample) : 0,
        duration,
        size: getRemoteAudioSize(headers),
        type,
        mimeType,
        container: typeof format.container === 'string' ? format.container : '',
        codec: typeof format.codec === 'string' ? format.codec : '',
        lossless: format.lossless === true,
    }
}

const getTrustedResourceHeaderAllowList = urlObj => {
    if (!urlObj) return trustedResourceHeaderNames
    if (urlObj.hostname === 'passport.bilibili.com' || urlObj.hostname === 'api.bilibili.com') {
        return trustedBiliResourceHeaderNames
    }
    return trustedResourceHeaderNames
}

function registerRemoteMediaIpc({ ipcMain }) {
    ipcMain.removeHandler('trusted-resource-request')
    ipcMain.handle('trusted-resource-request', async (e, request = {}) => {
        const parsedUrl = parseUrlSafely(request.url)
        const option = request?.option && typeof request.option === 'object' ? request.option : request
        const method = normalizeHttpMethod(option?.method || request.method)
        if (!isTrustedExternalFetchUrl(parsedUrl) || method !== 'get') {
            throw new Error('unsupported-trusted-resource-request')
        }

        const requestUrl = parsedUrl.toString()

        try {
            const response = await requestWithTransientRetry({
                url: requestUrl,
                method: 'get',
                params: normalizePlainObject(option.params),
                headers: normalizeRequestHeaders(option.headers, getTrustedResourceHeaderAllowList(parsedUrl)),
                timeout: normalizeTimeout(option.timeout),
                responseType: normalizeResponseType(option.responseType),
                validateStatus: () => true,
            }, trustedResourceRetryDelays)

            if (response.status < 200 || response.status >= 300) {
                return buildTrustedResourceErrorPayload({ response }, requestUrl)
            }

            return decorateBiliQrPollResponse(parsedUrl, response.data, response.headers)
        } catch (error) {
            return buildTrustedResourceErrorPayload(error, requestUrl)
        }
    })
    ipcMain.removeHandler('audio-buffer-request')
    ipcMain.handle('audio-buffer-request', async (e, request = {}) => {
        const parsedUrl = parseUrlSafely(request.url)
        const option = request?.option && typeof request.option === 'object' ? request.option : request
        if (!isTrustedAudioFetchUrl(parsedUrl)) {
            throw new Error('unsupported-audio-buffer-request')
        }

        const response = await requestWithTransientRetry({
            url: parsedUrl.toString(),
            method: 'get',
            params: normalizePlainObject(option.params),
            headers: normalizeRequestHeaders(option.headers, trustedResourceHeaderNames),
            timeout: normalizeTimeout(option.timeout || 45000),
            responseType: 'arraybuffer',
            validateStatus: () => true,
        }, trustedResourceRetryDelays)

        if (response.status < 200 || response.status >= 300) {
            throw buildTrustedResourceError({ response }, parsedUrl.toString())
        }

        return Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data)
    })
    ipcMain.removeHandler('remote-audio-metadata')
    ipcMain.handle('remote-audio-metadata', async (_event, request = {}) => {
        const requestUrl = typeof request === 'string' ? request : request?.url
        const parsedUrl = parseUrlSafely(requestUrl)
        const option = request?.option && typeof request.option === 'object' ? request.option : request
        if (!isSafeRemoteAudioMetadataUrl(parsedUrl)) {
            throw new Error('unsupported-remote-audio-metadata-request')
        }

        const headers = normalizeRequestHeaders(option.headers, audioMetadataHeaderNames)
        let hasAccept = false
        for (const key of Object.keys(headers)) {
            const lower = key.toLowerCase()
            if (lower === 'range') delete headers[key]
            else if (lower === 'accept') hasAccept = true
        }
        headers.Range = `bytes=0-${remoteAudioMetadataMaxBytes - 1}`
        if (!hasAccept) headers.Accept = 'audio/*,*/*'

        const response = await requestWithTransientRetry({
            url: parsedUrl.toString(),
            method: 'get',
            params: normalizePlainObject(option.params),
            headers,
            timeout: normalizeTimeout(option.timeout || remoteAudioMetadataTimeoutMs),
            responseType: 'arraybuffer',
            maxContentLength: remoteAudioMetadataMaxContentLength,
            maxBodyLength: remoteAudioMetadataMaxContentLength,
            validateStatus: () => true,
        }, trustedResourceRetryDelays)

        if (response.status < 200 || response.status >= 300) {
            throw buildTrustedResourceError({ response }, parsedUrl.toString())
        }

        const buffer = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data || [])
        if (!buffer.length) return null

        const mimeType = normalizeContentType(response.headers?.['content-type'])
        const metadata = await parseBuffer(buffer, mimeType || undefined, {
            duration: false,
            skipCovers: true,
        })
        return buildRemoteAudioMetadata(metadata, response.headers || {}, parsedUrl.toString())
    })
}

module.exports = { registerRemoteMediaIpc }
