import { createRequestCache } from '../requestCache.mjs'

// 登录流程只需使账号相关的数据失效，无需提前加载播放器和预取逻辑。
export const assets = createRequestCache({ limit: 80 })
export const songDetails = createRequestCache({ limit: 32, ttl: 60 * 1000 })
export const tracks = createRequestCache({ limit: 80, ttl: 10 * 60 * 1000, accept: track => !!track?.url })
export const audioMetadata = createRequestCache({ limit: 80, ttl: 30 * 60 * 1000 })
// 歌词原始请求仅共享在途结果，预取完成后由 assets 管理。
export const lyricRequests = createRequestCache({ limit: 0 })

export function clearAccountPlaybackCache() {
    assets.clear()
    songDetails.clear()
    tracks.clear()
    audioMetadata.clear()
    lyricRequests.clear()
}

// 本地封面是整张 Base64 图片，最多保留两首，重新扫描目录时清空。
export const localAssets = createRequestCache({ limit: 2 })
