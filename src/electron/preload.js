const { contextBridge, ipcRenderer, webUtils } = require('electron')
const { pathToFileURL } = require('url')

const TRUSTED_RESOURCE_ERROR_MARKER = '__hydrogenMusicTrustedResourceError'
const IS_LINUX = process.platform === 'linux'
const IS_MAC = process.platform === 'darwin'

const send = (channel) => (...args) => ipcRenderer.send(channel, ...args)
const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args)

function on(channel, callback) {
    if (typeof callback !== 'function') return () => {}
    ipcRenderer.on(channel, callback)
    return () => ipcRenderer.removeListener(channel, callback)
}

function onPayload(channel, transform) {
    return (callback) => {
        if (typeof callback !== 'function') return () => {}
        const listener = (_event, ...args) => callback(...(transform ? transform(...args) : args))
        return on(channel, listener)
    }
}

function toFileUrl(filePathOrUrl) {
    if (!filePathOrUrl || typeof filePathOrUrl !== 'string') return ''
    const value = filePathOrUrl.trim()
    if (!value) return ''
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) return value
    try {
        return pathToFileURL(value).toString()
    } catch (_) {}

    const normalized = value.replace(/\\/g, '/')
    const withLeadingSlash = /^[a-zA-Z]:\//.test(normalized) ? `/${normalized}` : normalized
    const encoded = encodeURI(withLeadingSlash).replace(/#/g, '%23').replace(/\?/g, '%3F')
    return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`
}

function requestTrustedResource(request) {
    return ipcRenderer.invoke('trusted-resource-request', request).then((response) => {
        if (response && typeof response === 'object' && response[TRUSTED_RESOURCE_ERROR_MARKER]) {
            const error = new Error(response.message || 'trusted-resource-request-failed')
            if (response.code) error.code = response.code
            if (response.status) error.status = response.status
            if (response.statusText) error.statusText = response.statusText
            throw error
        }
        return response
    })
}

contextBridge.exposeInMainWorld('windowApi', {
    windowMin: send('window-min'),
    windowMax: send('window-max'),
    windowClose: send('window-close'),
    getWindowMaximizedState: invoke('window-is-maximized'),
    onWindowMaximizedChange: onPayload('window-maximized-changed', isMaximized => [Boolean(isMaximized)]),
    onWindowVisibilityChange(callback) {
        if (typeof callback !== 'function') return () => {}
        const unsubscribe = on('window-visibility-changed', (_event, visible) => callback(visible))
        ipcRenderer.send('request-window-visibility')
        return unsubscribe
    },
    toRegister: send('to-register'),
    beforeQuit: cb => on('player-save', cb),
    exitApp: send('exit-app'),
    download: send('download'),
    downloadNext: cb => on('download-next', cb),
    downloadProgress: cb => on('download-progress', cb),
    downloadError: onPayload('download-error'),
    downloadPause: send('download-pause'),
    downloadResume: send('download-resume'),
    downloadCancel: send('download-cancel'),
    scanLocalMusic: send('scan-local-music'),
    localMusicFiles: cb => on('local-music-files', cb),
    localMusicCount: cb => on('local-music-count', cb),
    getLocalMusicImage: invoke('get-image-base64'),
    getPathForFile(file) {
        try {
            return webUtils?.getPathForFile?.(file) || ''
        } catch (_) {
            return ''
        }
    },
    getAudioCoverFromBuffer: invoke('get-audio-cover-base64-buffer'),
    toFileUrl,
    playOrPauseMusic: cb => on('music-playing-control', cb),
    playOrPauseMusicCheck: send('music-playing-check'),
    lastOrNextMusic: cb => on('music-song-control', cb),
    changeMusicPlaymode: cb => on('music-playmode-control', cb),
    changeTrayMusicPlaymode: send('music-playmode-tray-change'),
    volumeUp: cb => on('music-volume-up', cb),
    volumeDown: cb => on('music-volume-down', cb),
    musicProcessControl: cb => on('music-process-control', cb),
    hidePlayer: cb => on('hide-player', cb),
    setSettings: invoke('set-settings'),
    setRememberWindowSize: invoke('set-remember-window-size'),
    getSettings: invoke('get-settings'),
    getSystemFonts: invoke('system-fonts:list'),
    openFile: invoke('dialog:openFile'),
    clearLocalMusicData: send('clear-local-music-data'),
    registerShortcuts: send('register-shortcuts'),
    unregisterShortcuts: send('unregister-shortcuts'),
    getLastPlaylist: invoke('get-last-playlist'),
    openLocalFolder: send('open-local-folder'),
    saveLastPlaylist: send('save-last-playlist'),
    saveLastPlaybackProgress: send('save-last-playback-progress'),
    getBiliVideo: invoke('get-bili-video'),
    downloadVideoProgress: cb => on('download-video-progress', cb),
    cancelDownloadMusicVideo: send('cancel-download-music-video'),
    musicVideoIsExists: invoke('music-video-isexists'),
    clearUnusedVideo: invoke('clear-unused-video'),
    deleteMusicVideo: invoke('delete-music-video'),
    getLocalSongAssets: invoke('get-local-song-assets'),
    copyTxt: send('copy-txt'),
    checkUpdate: onPayload('check-update'),
    manualUpdateAvailable: onPayload('manual-update-available'),
    updateNotAvailable: onPayload('update-not-available'),
    updateDownloadProgress: onPayload('update-download-progress'),
    updateDownloaded: onPayload('update-downloaded'),
    updateError: onPayload('update-error'),
    checkForUpdate: send('check-for-update'),
    whenNcmApiReady: invoke('ncm-api-ready-state'),
    requestNcmApi: invoke('ncm-api-request'),
    submitNcmClientLog: invoke('ncm-client-log-submit'),
    requestTrustedResource,
    requestAudioArrayBuffer: invoke('audio-buffer-request'),
    getRemoteAudioMetadata: invoke('remote-audio-metadata'),
    readLocalAudioBuffer: invoke('read-local-audio-buffer'),
    getHifiOutputState: invoke('hifi-output:get-state'),
    selectHifiOutputMpv: invoke('hifi-output:select-mpv'),
    listHifiOutputDevices: invoke('hifi-output:list-devices'),
    startHifiOutput: invoke('hifi-output:start'),
    setHifiOutputPaused: (sessionId, paused) => ipcRenderer.invoke('hifi-output:set-paused', { sessionId, paused }),
    seekHifiOutput: (sessionId, position) => ipcRenderer.invoke('hifi-output:seek', { sessionId, position }),
    setHifiOutputVolume: (sessionId, volume) => ipcRenderer.invoke('hifi-output:set-volume', { sessionId, volume }),
    setHifiOutputLoop: (sessionId, loop) => ipcRenderer.invoke('hifi-output:set-loop', { sessionId, loop }),
    stopHifiOutput: (sessionId) => ipcRenderer.invoke('hifi-output:stop', { sessionId }),
    onHifiOutputEvent: onPayload('hifi-output:event'),
    clearNcmApiCookies: invoke('ncm-api-cookie-clear'),
    downloadUpdate: send('download-update'),
    installUpdate: send('install-update'),
    cancelUpdate: send('cancel-update'),
    setWindowTile: send('set-window-title'),
    updatePlaylistStatus: send('music-playlist-status'),
    updateDockMenu(songInfo) {
        if (!IS_MAC) return
        try { ipcRenderer.send('update-dock-menu', songInfo) } catch (_) {}
    },
})

// 桌面歌词窗口控制与数据同步 API
contextBridge.exposeInMainWorld('electronAPI', {
    createLyricWindow: invoke('create-lyric-window'),
    closeLyricWindow: invoke('close-lyric-window'),
    setLyricWindowMovable: invoke('set-lyric-window-movable'),
    onLyricUpdate: cb => on('lyric-update', cb),
    requestLyricData: send('request-lyric-data'),
    updateLyricData: send('update-lyric-data'),
    getCurrentLyricData: cb => on('get-current-lyric-data', cb),
    isLyricWindowVisible: invoke('is-lyric-window-visible'),
    resizeWindow: (width, height) => ipcRenderer.invoke('resize-lyric-window', { width, height }),
    notifyLyricWindowClosed: send('lyric-window-closed'),
    onDesktopLyricClosed: cb => on('desktop-lyric-closed', cb),
    getLyricWindowBounds: invoke('get-lyric-window-bounds'),
    setLyricWindowResizable: (resizable) => ipcRenderer.send('set-lyric-window-resizable', { resizable }),
    getLyricWindowMinMax: invoke('get-lyric-window-min-max'),
    setLyricWindowMinMax: (minWidth, minHeight, maxWidth, maxHeight) => (
        ipcRenderer.send('set-lyric-window-min-max', { minWidth, minHeight, maxWidth, maxHeight })
    ),
    getLyricWindowContentBounds: invoke('get-lyric-window-content-bounds'),
    moveLyricWindowContentTo: (x, y, width, height) => (
        ipcRenderer.send('move-lyric-window-content-to', { x, y, width, height })
    ),
})

// Linux MPRIS 媒体控制桥接（非 Linux 端静默跳过 IPC 序列化）
const linuxSend = (channel) => (...args) => {
    if (IS_LINUX) ipcRenderer.send(channel, ...args)
}
const linuxOn = (channel, callback) => (IS_LINUX ? on(channel, callback) : () => {})
const linuxOnPayload = (channel) => (callback) => (IS_LINUX ? onPayload(channel)(callback) : () => {})

contextBridge.exposeInMainWorld('playerApi', {
    switchRepeatMode: linuxSend('switchRepeatMode'),
    switchShuffle: linuxSend('switchShuffle'),
    sendMetaData: linuxSend('metadata'),
    sendPlayerCurrentTrackTime: linuxSend('playerCurrentTrackTime'),
    onSetPosition: linuxOnPayload('setPosition'),
    onNext: cb => linuxOn('next', cb),
    onPrevious: cb => linuxOn('previous', cb),
    onPlayM: cb => linuxOn('play', cb),
    onPlayPause: cb => linuxOn('playpause', cb),
    onPauseM: cb => linuxOn('pause', cb),
    onRepeat: cb => linuxOn('repeat', cb),
    onShuffle: cb => linuxOn('shuffle', cb),
    setVolume: linuxSend('setVolume'),
    onVolumeChanged: linuxOnPayload('volume_changed'),
})

contextBridge.exposeInMainWorld('process', {
    platform: process.platform,
})
