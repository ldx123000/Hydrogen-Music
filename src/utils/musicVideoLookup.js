const VERIFY_CACHE_TTL_MS = 900
const lookups = new Map()

export function invalidateStoredMusicVideoVerifyCache(songId) {
    const id = String(songId ?? '').trim()
    if (id) lookups.delete(id)
    else lookups.clear()
}

export async function verifyStoredMusicVideo(songId, { forceRefresh = false, cacheMs = VERIFY_CACHE_TTL_MS } = {}) {
    const id = String(songId ?? '').trim()
    if (!id) return false

    // 播放器和视频面板经常同时查询同一首歌。只保留本次请求及其短期结果。
    const now = Date.now()
    for (const [key, entry] of lookups) {
        if (entry.expiresAt <= now) lookups.delete(key)
    }
    let entry = lookups.get(id)
    if (!entry || forceRefresh) {
        entry = {
            expiresAt: Infinity,
            request: windowApi.musicVideoIsExists({ id: songId, method: 'verify' }),
        }
        lookups.set(id, entry)
        try {
            const result = await entry.request
            entry.expiresAt = Date.now() + cacheMs
            return structuredClone(result)
        } catch (error) {
            if (lookups.get(id) === entry) lookups.delete(id)
            throw error
        }
    }
    return structuredClone(await entry.request)
}
