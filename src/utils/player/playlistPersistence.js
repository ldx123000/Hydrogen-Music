export async function loadStoredPlaylist() {
    try {
        const playlist = await windowApi.getLastPlaylist()
        return playlist && typeof playlist === 'object' ? playlist : null
    } catch (error) {
        console.warn('读取上次播放队列失败:', error)
        return null
    }
}

export function saveStoredPlaylist(playlist) {
    try {
        const saved = windowApi.saveLastPlaylist(JSON.stringify(playlist))
        saved?.catch?.(error => console.warn('保存播放队列失败:', error))
        return true
    } catch (error) {
        console.warn('保存播放队列失败:', error)
        return false
    }
}

export function saveStoredPlaybackProgress(progressState) {
    try {
        const saved = windowApi.saveLastPlaybackProgress(progressState)
        saved?.catch?.(error => console.warn('保存播放进度失败:', error))
    } catch (error) {
        // 存储空间耗尽时仍需完成暂停，尤其是 Android 耳机断连。
        console.warn('保存播放进度失败:', error)
    }
}

export function persistPlaylistBeforeExit(playlist) {
    windowApi.exitApp(JSON.stringify(playlist))
}
