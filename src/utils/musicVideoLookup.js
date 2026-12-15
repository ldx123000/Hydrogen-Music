import { createRequestCache } from './requestCache.mjs'

// 播放器和视频面板经常同时查询同一首歌，包括尚未关联视频的歌曲。
const lookups = createRequestCache({ limit: 32, ttl: 900 })

export function invalidateStoredMusicVideoVerifyCache(songId) {
    lookups.clear(String(songId ?? '').trim() || undefined)
}

export async function verifyStoredMusicVideo(songId, { forceRefresh = false } = {}) {
    const id = String(songId ?? '').trim()
    if (!id) return false
    const result = await lookups.load(id,
        () => windowApi.musicVideoIsExists({ id: songId, method: 'verify' }), forceRefresh)
    return structuredClone(result)
}
