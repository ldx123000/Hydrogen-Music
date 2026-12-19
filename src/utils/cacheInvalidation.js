const DEFAULT_CACHE_INVALIDATION_TTL_MS = 130000
const activeWindows = new Map()

const CACHE_INVALIDATION_KEYS = Object.freeze({
    playlist: 'playlist',
    albumSublist: 'album-sublist',
    artistSublist: 'artist-sublist',
})

const CACHE_INVALIDATION_URLS = Object.freeze({
    playlist: ['/playlist/detail', '/playlist/track/all'],
    albumSublist: ['/album/sublist'],
    artistSublist: ['/artist/sublist'],
})

function normalizeUrls(urls) {
    if (!Array.isArray(urls)) return []
    const seen = new Set()
    const normalized = []
    for (const url of urls) {
        const value = String(url || '').trim()
        if (!value || seen.has(value)) continue
        seen.add(value)
        normalized.push(value)
    }
    return normalized
}

export function needsTimestamp(url) {
    if (!url || activeWindows.size === 0) return false
    for (const entry of activeWindows.values()) {
        if (entry.urls.has(url)) return true
    }
    return false
}

export function clearCacheInvalidationWindows() {
    for (const entry of activeWindows.values()) {
        clearTimeout(entry.timerId)
    }
    activeWindows.clear()
}

export function scheduleCacheInvalidationWindow(key, urls, ttlMs = DEFAULT_CACHE_INVALIDATION_TTL_MS) {
    const cacheKey = String(key || '').trim()
    const normalizedUrls = normalizeUrls(urls)
    if (!cacheKey || normalizedUrls.length === 0) return

    const safeTtlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
        ? Math.floor(Number(ttlMs))
        : DEFAULT_CACHE_INVALIDATION_TTL_MS

    const existing = activeWindows.get(cacheKey)
    if (existing) clearTimeout(existing.timerId)

    const entry = {
        urls: new Set(normalizedUrls),
        timerId: null,
    }
    entry.timerId = setTimeout(() => {
        if (activeWindows.get(cacheKey) === entry) activeWindows.delete(cacheKey)
    }, safeTtlMs)
    activeWindows.set(cacheKey, entry)
}

export function schedulePlaylistCacheInvalidation(ttlMs = DEFAULT_CACHE_INVALIDATION_TTL_MS) {
    scheduleCacheInvalidationWindow(CACHE_INVALIDATION_KEYS.playlist, CACHE_INVALIDATION_URLS.playlist, ttlMs)
}

export function scheduleAlbumSublistCacheInvalidation(ttlMs = DEFAULT_CACHE_INVALIDATION_TTL_MS) {
    scheduleCacheInvalidationWindow(CACHE_INVALIDATION_KEYS.albumSublist, CACHE_INVALIDATION_URLS.albumSublist, ttlMs)
}

export function scheduleArtistSublistCacheInvalidation(ttlMs = DEFAULT_CACHE_INVALIDATION_TTL_MS) {
    scheduleCacheInvalidationWindow(CACHE_INVALIDATION_KEYS.artistSublist, CACHE_INVALIDATION_URLS.artistSublist, ttlMs)
}
