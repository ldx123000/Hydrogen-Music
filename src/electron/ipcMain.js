const { ipcMain, shell, dialog, globalShortcut, Menu, clipboard, session } = require('electron')
const Store = require('electron-store').default
const { registerLocalMediaIpc } = require('./ipc/localMediaIpc')
const { registerPlaybackIpc } = require('./ipc/playbackIpc')
const { registerLyricWindowIpc } = require('./ipc/lyricWindowIpc')
const { registerUpdateIpc } = require('./ipc/updateIpc')
const { registerSettingsIpc } = require('./ipc/settingsIpc')
const { registerHifiOutputIpc } = require('./hifiOutput')
const { listSystemFonts } = require('./systemFonts')
const { isHttpUrl, parseUrlSafely } = require('./ipcHelpers')
const { registerNcmIpc } = require('./ipc/ncmIpc')
const { registerRemoteMediaIpc } = require('./ipc/remoteMediaIpc')
const { registerMusicVideoIpc, getVideoStorageRoots } = require('./ipc/musicVideoIpc')
const registerShortcuts = require('./shortcuts')
const lyricWindow = require('./lyricWindow')
const { updateMacTrackMenus } = require('./dockMenu')
const { getMainWindow, sendToMainWindow, setMainWindow } = require('./mainWindowBridge')
const { getSharedSettingsStore } = require('./settingsStore')

const moduleState = {
    initialized: false,
    removeWindowStateListeners: null,
    updateApi: null,
}

function sendWindowMaximizedState() {
    const win = getMainWindow()
    if (!win) return
    sendToMainWindow('window-maximized-changed', win.isMaximized())
}

// 主窗口关闭了 backgroundThrottling，document.hidden 不能反映最小化和托盘隐藏。
function sendWindowVisibility() {
    const win = getMainWindow()
    if (!win) return
    sendToMainWindow('window-visibility-changed', win.isVisible() && !win.isMinimized())
}

function attachWindowStateListeners(win) {
    moduleState.removeWindowStateListeners?.()

    if (!win || win.isDestroyed?.()) {
        moduleState.removeWindowStateListeners = null
        return
    }

    const listeners = [
        ['maximize', sendWindowMaximizedState],
        ['unmaximize', sendWindowMaximizedState],
        ['restore', sendWindowMaximizedState],
        ['restore', sendWindowVisibility],
        ['minimize', sendWindowVisibility],
        ['show', sendWindowVisibility],
        ['hide', sendWindowVisibility],
    ]
    for (const [event, listener] of listeners) win.on(event, listener)
    moduleState.removeWindowStateListeners = () => {
        for (const [event, listener] of listeners) win.removeListener(event, listener)
    }
}

async function showOpenDirectoryDialog() {
    const { canceled, filePaths } = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (canceled) return null
    return filePaths[0]
}

module.exports = function registerMainIpc(win, app, options = {}) {
    setMainWindow(win)
    attachWindowStateListeners(win)

    if (moduleState.initialized) return moduleState.updateApi
    moduleState.initialized = true

    const settingsStore = options.settingsStore || getSharedSettingsStore()
    const musicVideoStore = new Store({ name: 'musicVideo' })
    const getConfiguredMediaRoots = () => settingsStore.getConfiguredMediaRoots(getVideoStorageRoots)

    ipcMain.on('window-min', () => {
        getMainWindow()?.minimize()
    })

    ipcMain.on('request-window-visibility', sendWindowVisibility)
    ipcMain.removeHandler('window-is-maximized')
    ipcMain.handle('window-is-maximized', () => getMainWindow()?.isMaximized?.() || false)

    ipcMain.on('window-max', () => {
        const activeWin = getMainWindow()
        if (!activeWin) return
        if (activeWin.isMaximized()) activeWin.unmaximize()
        else activeWin.maximize()
    })

    ipcMain.on('window-close', () => {
        const activeWin = getMainWindow()
        if (!activeWin) return
        const quitAppPreference = settingsStore.get('settings.other.quitApp') === 'quit' ? 'quit' : 'minimize'
        if (quitAppPreference === 'minimize') activeWin.hide()
        else activeWin.close()
    })

    ipcMain.on('to-register', (_e, url) => {
        const parsedUrl = parseUrlSafely(url)
        if (!isHttpUrl(parsedUrl)) return
        shell.openExternal(parsedUrl.toString())
    })

    registerNcmIpc({
        ipcMain,
        getWindow: getMainWindow,
        getSession: () => getMainWindow()?.webContents?.session || session.defaultSession,
        waitForNcmApiReady: options.waitForNcmApiReady,
    })
    registerRemoteMediaIpc({ ipcMain })
    registerMusicVideoIpc({ ipcMain, getWindow: getMainWindow, settingsStore, musicVideoStore })
    const normalizeAllowedMediaPath = registerLocalMediaIpc({ ipcMain, shell, getConfiguredMediaRoots })
    registerPlaybackIpc({
        ipcMain,
        app,
        quitAfterSave: options.quitAfterSave,
        playlistStore: new Store({ name: 'lastPlaylist' }),
        progressStore: new Store({ name: 'lastPlaybackProgress' }),
    })
    registerLyricWindowIpc({ ipcMain, getWindow: getMainWindow, lyricFunctions: lyricWindow })
    moduleState.updateApi = registerUpdateIpc({ ipcMain, getWindow: getMainWindow, app })
    registerSettingsIpc({ ipcMain, settingsStore, getWindow: getMainWindow, registerShortcuts })
    registerHifiOutputIpc({
        ipcMain,
        dialog,
        app,
        getWindow: getMainWindow,
        normalizeAllowedMediaPath,
    })

    ipcMain.handle('system-fonts:list', () => listSystemFonts())
    ipcMain.handle('dialog:openFile', async () => {
        try {
            return await showOpenDirectoryDialog()
        } catch (error) {
            console.error('打开目录选择器失败:', error)
            return null
        }
    })
    ipcMain.on('register-shortcuts', () => {
        registerShortcuts(getMainWindow(), settingsStore)
    })
    ipcMain.on('unregister-shortcuts', () => {
        Menu.setApplicationMenu(null)
        globalShortcut.unregisterAll()
    })
    ipcMain.on('copy-txt', (_e, txt) => {
        clipboard.writeText(String(txt ?? ''))
    })
    ipcMain.on('set-window-title', (_e, title) => {
        getMainWindow()?.setTitle(String(title ?? ''))
    })
    ipcMain.on('update-dock-menu', (_e, songInfo) => {
        if (process.platform !== 'darwin') return
        if (!songInfo || typeof songInfo !== 'object' || !songInfo.name) return
        updateMacTrackMenus(songInfo)
    })

    return moduleState.updateApi
}
