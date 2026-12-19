const { ipcMain } = require('electron')
const Store = require('electron-store').default
const { createLocalLibrary } = require('./localLibrary')
const { sendToMainWindow } = require('./mainWindowBridge')
const { getSharedSettingsStore } = require('./settingsStore')

let registered = false

module.exports = function registerLocalMusic(_win, settingsStore = getSharedSettingsStore()) {
    if (registered) return
    registered = true
    const library = createLocalLibrary(new Store({ name: 'localMusic' }))

    ipcMain.on('scan-local-music', async (_event, { type, refresh, silent } = {}) => {
        if (type !== 'downloaded' && type !== 'local') return
        try {
            const local = settingsStore.get('settings.local')
            const roots = type === 'downloaded'
                ? [local?.downloadFolder].filter(Boolean)
                : local?.localFolder || []
            const result = await library.load(type, roots, refresh, count => {
                if (!silent) sendToMainWindow('local-music-count', count)
            })
            if (result) sendToMainWindow('local-music-files', result)
        } catch (error) {
            console.error('读取本地曲库失败:', error)
            sendToMainWindow('local-music-files', { type, error: error.message })
        }
    })

    ipcMain.on('clear-local-music-data', (_event, type, keepCache) => {
        if (type === 'downloaded' || type === 'local') library.clear(type, keepCache)
    })
}
