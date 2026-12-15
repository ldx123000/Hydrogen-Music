const { ipcMain } = require('electron')
const Store = require('electron-store').default
const { createLocalLibrary } = require('./localLibrary')

let windowRef
let registered = false

function send(channel, payload) {
    if (windowRef && !windowRef.isDestroyed() && !windowRef.webContents.isDestroyed()) {
        windowRef.webContents.send(channel, payload)
    }
}

module.exports = function registerLocalMusic(win) {
    windowRef = win
    if (registered) return
    registered = true
    const settings = new Store({ name: 'settings' })
    const library = createLocalLibrary(new Store({ name: 'localMusic' }))

    ipcMain.on('scan-local-music', async (_event, { type, refresh } = {}) => {
        if (type !== 'downloaded' && type !== 'local') return
        try {
            const local = settings.get('settings.local')
            const roots = type === 'downloaded'
                ? [local?.downloadFolder].filter(Boolean)
                : local?.localFolder || []
            const result = await library.load(type, roots, refresh, count => send('local-music-count', count))
            if (result) send('local-music-files', result)
        } catch (error) {
            console.error('读取本地曲库失败:', error)
            send('local-music-files', { type, error: error.message })
        }
    })

    ipcMain.on('clear-local-music-data', (_event, type) => {
        if (type === 'downloaded' || type === 'local') library.clear(type)
    })
}
