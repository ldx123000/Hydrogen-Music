function registerPlaybackIpc({ ipcMain, app, playlistStore, progressStore }) {
    function savePlaylist(serialized) {
        const playlist = typeof serialized === 'string' ? JSON.parse(serialized) : serialized
        if (!playlist) return
        playlistStore.set('playlist', { ...playlist, updatedAt: Date.now() })
        // 同一毫秒也可能先后收到完整队列和进度。新队列覆盖之前的独立进度。
        progressStore.delete('progress')
    }

    ipcMain.on('save-last-playlist', (_event, playlist) => savePlaylist(playlist))
    ipcMain.on('save-last-playback-progress', (_event, state) => {
        const progress = Number(state.progress)
        const index = Number(state.currentIndex)
        progressStore.set('progress', {
            progress: Number.isFinite(progress) && progress >= 0 ? progress : 0,
            songId: state.songId ?? null,
            currentIndex: Number.isFinite(index) && index >= 0 ? Math.floor(index) : 0,
            updatedAt: Date.now(),
        })
    })
    ipcMain.on('exit-app', (_event, playlist) => {
        savePlaylist(playlist)
        app.quit()
    })
    ipcMain.handle('get-last-playlist', () => {
        const playlist = playlistStore.get('playlist')
        if (!playlist) return null
        // 完整队列自带进度，只有之后的独立进度才覆盖它。
        const progress = progressStore.get('progress')
        return progress && progress.updatedAt >= (playlist.updatedAt || 0)
            ? { ...playlist, ...progress }
            : playlist
    })
}

module.exports = { registerPlaybackIpc }
