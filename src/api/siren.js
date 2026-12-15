import { createRequestCache } from '../utils/requestCache.mjs'

const SIREN_API_BASE = 'https://monster-siren.hypergryph.com/api'
const DEFAULT_REQUEST_TIMEOUT = 15000

const albumsCache = createRequestCache({ limit: 1 })
const albumDetailCache = createRequestCache({ limit: 80 })
const songCache = createRequestCache({ limit: 160 })
const lyricCache = createRequestCache({ limit: 80 })

function buildRequestConfig(extraOptions = {}) {
    const headers = {
        Accept: 'application/json, text/plain, */*',
        ...(extraOptions.headers || {}),
    }

    return {
        timeout: DEFAULT_REQUEST_TIMEOUT,
        ...extraOptions,
        headers,
    }
}

async function requestViaMain(url, options = {}) {
    if (!windowApi || typeof windowApi.requestTrustedResource !== 'function') {
        throw new Error('windowApi.requestTrustedResource 不可用')
    }

    return windowApi.requestTrustedResource({
        url,
        option: buildRequestConfig(options),
    })
}

async function requestSirenJson(path, options = {}) {
    const payload = await requestViaMain(`${SIREN_API_BASE}${path}`, options)
    if (payload && payload.code === 0 && payload.data !== undefined) return payload.data
    throw new Error(payload?.msg || payload?.message || '塞壬唱片接口请求失败')
}

export async function getSirenAlbums(force = false) {
    return albumsCache.load('albums', async () => {
        const data = await requestSirenJson('/albums')
        return Array.isArray(data) ? data : []
    }, force)
}

export async function getSirenAlbumDetail(albumCid, options = {}) {
    const cacheKey = String(albumCid || '').trim()
    if (!cacheKey) throw new Error('缺少专辑 ID')
    return albumDetailCache.load(cacheKey, () => requestSirenJson(`/album/${encodeURIComponent(cacheKey)}/detail`), options.force)
}

export async function getSirenSong(songCid, options = {}) {
    const cacheKey = String(songCid || '').trim()
    if (!cacheKey) throw new Error('缺少歌曲 ID')
    return songCache.load(cacheKey, () => requestSirenJson(`/song/${encodeURIComponent(cacheKey)}`), options.force)
}

export async function getSirenLyricText(lyricUrl, options = {}) {
    const cacheKey = String(lyricUrl || '').trim()
    if (!cacheKey) return ''
    return lyricCache.load(cacheKey, async () => {
        const payload = await requestViaMain(cacheKey, {
            responseType: 'text', headers: { Accept: 'text/plain, */*' },
        })
        return typeof payload === 'string' ? payload : String(payload || '')
    }, options.force)
}
