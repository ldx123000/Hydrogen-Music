import { clearAccountPlaybackCache } from './player/playbackCache'
import pinia from '../store/pinia'
import { useCloudStore } from '../store/cloudStore'
import { useLibraryStore } from '../store/libraryStore'
import { useOtherStore } from '../store/otherStore'
import { useUserStore } from '../store/userStore'
import { clearLoginCookies } from './authority'
import { clearBreakingNewsDetailCache } from './breakingNewsDetail'
import { clearCacheInvalidationWindows } from './cacheInvalidation'

export async function clearAccountScopedState(options = {}) {
    const { clearCookies = true, clearSessionCookies = false, clearStores = true } = options

    if (clearCookies) {
        clearLoginCookies()
    }

    if (clearStores) {
        clearAccountPlaybackCache()
        clearBreakingNewsDetailCache()
        clearCacheInvalidationWindows()
        useUserStore(pinia).resetAccountState()
        useCloudStore(pinia).resetAccountState()
        useLibraryStore(pinia).resetAccountState()
        useOtherStore(pinia).resetAccountState()
    }

    if (clearSessionCookies && typeof windowApi !== 'undefined' && windowApi.clearNcmApiCookies) {
        try {
            await windowApi.clearNcmApiCookies()
        } catch (error) {
            console.warn('清理网易云会话失败:', error)
        }
    }
}
