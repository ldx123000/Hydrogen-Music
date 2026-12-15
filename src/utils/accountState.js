import { clearAccountPlaybackCache } from './player/playbackCache'
import pinia from '../store/pinia'
import { useCloudStore } from '../store/cloudStore'
import { useLibraryStore } from '../store/libraryStore'
import { useUserStore } from '../store/userStore'
import { clearLoginCookies } from './authority'

export async function clearAccountScopedState(options = {}) {
    const { clearCookies = true, clearSessionCookies = false, clearStores = true } = options

    if (clearCookies) {
        clearLoginCookies()
    }

    if (clearStores) {
        clearAccountPlaybackCache()
        useUserStore(pinia).resetAccountState()
        useCloudStore(pinia).resetAccountState()
        useLibraryStore(pinia).resetAccountState()
    }

    if (clearSessionCookies && typeof windowApi !== 'undefined' && windowApi.clearNcmApiCookies) {
        try {
            await windowApi.clearNcmApiCookies()
        } catch (error) {
            console.warn('清理网易云会话失败:', error)
        }
    }
}
