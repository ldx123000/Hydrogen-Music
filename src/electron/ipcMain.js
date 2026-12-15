const { ipcMain, shell, dialog, globalShortcut, Menu, clipboard } = require('electron')
const path = require('path')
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
const Store = require('electron-store').default;

const moduleState = {
    initialized: false,
    win: null,
    app: null,
    lyricFunctions: {},
    removeWindowStateListeners: null,
}

function createDynamicProxy(getTarget) {
    return new Proxy({}, {
        get(_target, property) {
            const currentTarget = getTarget()
            const value = currentTarget?.[property]
            return typeof value === 'function' ? value.bind(currentTarget) : value
        },
        set(_target, property, value) {
            const currentTarget = getTarget()
            if (!currentTarget) return true
            currentTarget[property] = value
            return true
        },
        has(_target, property) {
            const currentTarget = getTarget()
            return currentTarget ? property in currentTarget : false
        },
    })
}

function getActiveWindow() {
    return moduleState.win
}

function sendWindowMaximizedState() {
    const win = getActiveWindow()
    if (!win || win.isDestroyed?.()) return
    if (!win.webContents || win.webContents.isDestroyed?.()) return
    win.webContents.send('window-maximized-changed', win.isMaximized())
}

// 主窗口关闭了 backgroundThrottling，document.hidden 不能反映最小化和托盘隐藏。
function sendWindowVisibility() {
    const win = getActiveWindow()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send('window-visibility-changed', win.isVisible() && !win.isMinimized())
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

module.exports = function registerMainIpc(win, app, lyricFunctions = {}) {
    moduleState.win = win
    moduleState.app = app
    moduleState.lyricFunctions = lyricFunctions
    attachWindowStateListeners(win)

    if (moduleState.initialized) return
    moduleState.initialized = true
    win = createDynamicProxy(() => moduleState.win)
    app = createDynamicProxy(() => moduleState.app)
    lyricFunctions = createDynamicProxy(() => moduleState.lyricFunctions)

    const settingsStore = new Store({ name: 'settings' })
    const musicVideoStore = new Store({ name: 'musicVideo' })
    const getConfiguredMediaRoots = () => {
        const settings = settingsStore.get('settings') || {}
        const roots = []

        if (settings?.local?.downloadFolder) roots.push(settings.local.downloadFolder)
        if (Array.isArray(settings?.local?.localFolder)) roots.push(...settings.local.localFolder)
        roots.push(...getVideoStorageRoots(settings?.local?.videoFolder))

        return roots
            .filter(root => typeof root === 'string' && root.trim())
            .map(root => path.resolve(root))
    }

    ipcMain.on('window-min', () => {
        win.minimize()
    })

    ipcMain.on('request-window-visibility', sendWindowVisibility)
    ipcMain.removeHandler('window-is-maximized')
    ipcMain.handle('window-is-maximized', () => win?.isMaximized?.() || false)

    ipcMain.on('window-max', () => {
        if (win.isMaximized()) {
            win.unmaximize()
        } else {
            win.maximize()
        }
    })
    ipcMain.on('window-close', async () => {
        const settings = await settingsStore.get('settings')
        const quitAppPreference = settings?.other?.quitApp === 'quit' ? 'quit' : 'minimize'
        if (quitAppPreference == 'minimize') {
            win.hide()
        } else if (quitAppPreference == 'quit') {
            win.close()
        }
    })
    ipcMain.on('to-register', (e, url) => {
        const parsedUrl = parseUrlSafely(url)
        if (!isHttpUrl(parsedUrl)) return
        shell.openExternal(parsedUrl.toString())
    })

    registerNcmIpc({ ipcMain, win })
    registerRemoteMediaIpc({ ipcMain })
    registerMusicVideoIpc({ ipcMain, win, settingsStore, musicVideoStore })
    const normalizeAllowedMediaPath = registerLocalMediaIpc({ ipcMain, shell, getConfiguredMediaRoots })
    registerPlaybackIpc({
        ipcMain, app,
        playlistStore: new Store({ name: 'lastPlaylist' }),
        progressStore: new Store({ name: 'lastPlaybackProgress' }),
    })
    registerLyricWindowIpc({ ipcMain, win, lyricFunctions })
    registerUpdateIpc({ ipcMain, win, app })
    registerSettingsIpc({ ipcMain, settingsStore, win, registerShortcuts })
    registerHifiOutputIpc({
        ipcMain,
        dialog,
        app,
        getWindow: getActiveWindow,
        normalizeAllowedMediaPath,
    })
    ipcMain.handle('system-fonts:list', () => listSystemFonts())
    const handleOpenDirectoryDialog = async () => {
        try {
            return await showOpenDirectoryDialog()
        } catch (error) {
            console.error('打开目录选择器失败:', error)
            return null
        }
    }
    ipcMain.handle('dialog:openDirectory', handleOpenDirectoryDialog)
    ipcMain.handle('dialog:openFile', handleOpenDirectoryDialog)
    ipcMain.on('register-shortcuts', () => {
        registerShortcuts(win, settingsStore)
    })
    ipcMain.on('unregister-shortcuts', () => {
        Menu.setApplicationMenu(null)
        globalShortcut.unregisterAll()
    })
    ipcMain.on('copy-txt', (e, txt) => {
        clipboard.writeText(txt)
    })
    ipcMain.on('set-window-title', (e, title) => {
        win.setTitle(title)
    })

    // 处理更新 Dock 菜单的事件（仅限 macOS，有效负载保护）
    ipcMain.on('update-dock-menu', (e, songInfo) => {
        // 非 macOS 直接忽略，防止误调用引发标题回退等副作用
        if (process.platform !== 'darwin') return

        // 基本负载校验：需要包含 name 与 artist 字段
        if (!songInfo || typeof songInfo !== 'object' || !songInfo.name) return

        // 通知主进程窗口处理 Dock 菜单与菜单栏
        win.emit('update-dock-menu', songInfo)
    })
}
