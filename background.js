require('./src/shared/logSanitizer.mjs').installLogSanitizer()

const { app, BrowserWindow, globalShortcut, shell, screen } = require('electron')
const path = require('path')

process.env['ELECTRON_DISABLE_SECURITY_WARNINGS'] = 'true'

// Single-instance check runs before loading heavy backend modules.
if (!app.requestSingleInstanceLock()) {
    app.quit()
} else {
    const isCreateMpris = process.platform === 'linux'
    const isMac = process.platform === 'darwin'
    const DIST_INDEX_HTML = path.join(__dirname, 'dist', 'index.html')
    const PRELOAD_PATH = path.resolve(__dirname, './src/electron/preload.js')
    const APP_ICON_PATH = path.resolve(__dirname, './src/assets/icon/' + (process.platform === 'win32' ? 'icon.ico' : 'icon.png'))
    const isDevServer = () => process.resourcesPath.indexOf(path.join('node_modules')) !== -1

    let forceQuit = false
    let quitTimer = null
    let ncmApiReadyResolved = false
    let ncmApiReadyPayload = null
    const ncmApiReadyWaiters = []

    const { getMainWindow, setMainWindow, sendToMainWindow } = require('./src/electron/mainWindowBridge')
    const { getSharedSettingsStore } = require('./src/electron/settingsStore')
    const { createMainWindowState } = require('./src/electron/windowState')
    const { buildDockMenu } = require('./src/electron/dockMenu')

    function resolveNcmApiReady(payload) {
        if (ncmApiReadyResolved) return
        ncmApiReadyResolved = true
        ncmApiReadyPayload = payload
        while (ncmApiReadyWaiters.length > 0) {
            const waiter = ncmApiReadyWaiters.shift()
            try { waiter(payload) } catch (_) {}
        }
    }

    function waitForNcmApiReady() {
        if (ncmApiReadyResolved) return Promise.resolve(ncmApiReadyPayload)
        return new Promise(resolve => {
            ncmApiReadyWaiters.push(resolve)
        })
    }

    if (isCreateMpris) {
        app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,MediaSessionService')
    }
    try {
        app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport')
        app.commandLine.appendSwitch('ignore-gpu-blocklist')
    } catch (_) {}

    app.on('second-instance', () => {
        const win = getMainWindow()
        if (!win) return
        if (win.isMinimized()) win.restore()
        if (!win.isVisible()) win.show()
        win.focus()
    })

    app.on('window-all-closed', () => {
        if (!isMac) app.quit()
    })

    app.on('will-quit', () => {
        globalShortcut.unregisterAll()
    })

    function quitAfterSave() {
        clearTimeout(quitTimer)
        forceQuit = true
        app.quit()
    }

    // 系统菜单、托盘和窗口关闭共用一次保存。窗口失去响应时仍可退出。
    app.on('before-quit', event => {
        if (forceQuit) return
        if (!quitTimer && !sendToMainWindow('player-save')) {
            forceQuit = true
            return
        }
        event.preventDefault()
        if (quitTimer) return
        quitTimer = setTimeout(quitAfterSave, 600)
        quitTimer.unref()
    })

    const createWindow = () => {
        app.setName('Hydrogen Music')
        buildDockMenu()

        const Store = require('electron-store').default
        const settingsStore = getSharedSettingsStore()
        const windowStateStore = new Store({ name: 'window-state' })
        const windowState = createMainWindowState(
            settingsStore,
            windowStateStore,
            screen.getPrimaryDisplay().workAreaSize,
        )

        const win = new BrowserWindow({
            ...windowState.windowOptions,
            frame: isMac,
            titleBarStyle: isMac ? 'hiddenInset' : undefined,
            titleBarOverlay: isMac ? { color: '#00000000', symbolColor: '#000000', height: 35 } : undefined,
            title: 'Hydrogen Music',
            icon: APP_ICON_PATH,
            backgroundColor: '#fff',
            show: false,
            webPreferences: {
                preload: PRELOAD_PATH,
                webSecurity: !isDevServer(),
                nodeIntegration: false,
                contextIsolation: true,
                allowRunningInsecureContent: true,
                // Playback state transitions must keep running while the window is hidden.
                backgroundThrottling: false,
            },
        })
        setMainWindow(win)
        const restoreWindowState = windowState.manage(win)

        win.webContents.setWindowOpenHandler(({ url }) => {
            try {
                const parsedUrl = new URL(url)
                if (parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'http:') {
                    shell.openExternal(parsedUrl.toString())
                }
            } catch (_) {}
            return { action: 'deny' }
        })

        // Register IPC before loading renderer so packaged loadFile cannot race early calls.
        const registerMainIpc = require('./src/electron/ipcMain')
        const updateApi = registerMainIpc(win, app, { settingsStore, waitForNcmApiReady, quitAfterSave })

        if (isDevServer()) {
            win.loadURL('http://localhost:5173/')
            win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
                console.warn('Dev server not available, fallback to dist:', errorCode, errorDescription)
                try { win.loadFile(DIST_INDEX_HTML) } catch (e) { console.error('Fallback loadFile failed:', e) }
            })
        } else {
            win.loadFile(DIST_INDEX_HTML)
        }

        let hasShownMainWindow = false
        let postShowInitialized = false
        const showFallbackTimer = setTimeout(() => {
            if (!hasShownMainWindow) {
                console.warn('主窗口未触发 ready-to-show，使用超时兜底显示')
                showMainWindow()
                initPostShowFeatures()
            }
        }, 2500)

        const showMainWindow = () => {
            if (!win || win.isDestroyed() || hasShownMainWindow) return
            hasShownMainWindow = true
            clearTimeout(showFallbackTimer)
            restoreWindowState()
            win.show()
            try {
                if (isMac && typeof win.setTrafficLightPosition === 'function') {
                    win.setTrafficLightPosition({ x: 12, y: 10 })
                }
            } catch (_) {}
        }

        const initPostShowFeatures = () => {
            if (postShowInitialized) return
            postShowInitialized = true
            updateApi?.initAutoUpdater({ isDevServer: isDevServer() })
        }

        win.once('ready-to-show', () => {
            showMainWindow()
            initPostShowFeatures()
        })
        win.webContents.once('did-finish-load', () => {
            showMainWindow()
            initPostShowFeatures()
        })
        win.webContents.on('render-process-gone', (_event, details) => {
            console.error('主窗口渲染进程异常退出:', details)
        })
        win.webContents.on('console-message', (details) => {
            if (details.level === 'warning' || details.level === 'error') {
                console.error(
                    `Renderer console [${details.level}]`,
                    `${details.sourceId}:${details.lineNumber}`,
                    details.message,
                )
            }
        })
        win.once('closed', () => {
            clearTimeout(showFallbackTimer)
            if (getMainWindow() === win) setMainWindow(null)
        })
        win.on('close', (event) => {
            if (forceQuit) {
                if (getMainWindow() === win) setMainWindow(null)
                return
            }

            event.preventDefault()
            const quitAppPreference = settingsStore.get('settings.other.quitApp') === 'quit' ? 'quit' : 'minimize'
            if (quitAppPreference === 'minimize') {
                win.hide()
            } else app.quit()
        })

        // Initialize auxiliary main-process services (all idempotent across window recreation).
        require('./src/electron/download')(win, settingsStore)
        require('./src/electron/localmusic')(win, settingsStore)
        require('./src/electron/tray')(win, app, APP_ICON_PATH)
        require('./src/electron/shortcuts')(win, settingsStore)

        if (isCreateMpris) {
            try {
                const { createMpris } = require('./src/electron/mpris')
                if (typeof createMpris === 'function') createMpris(win)
            } catch (e) {
                console.warn('MPRIS module not available:', e)
            }
        }
    }

    app.whenReady().then(() => {
        process.on('uncaughtException', (err) => {
            console.error('捕获到未处理异常:', err)
        })

        createWindow()

        // Start embedded Netease API after creating the window so UI renders immediately.
        const startNeteaseMusicApi = require('./src/electron/services')
        startNeteaseMusicApi()
            .then((result) => {
                const payload = result && typeof result === 'object'
                    ? { ready: !!result.ready, ...(result.error ? { error: result.error } : {}) }
                    : { ready: true }
                if (payload.ready) console.log('Netease API 已就绪')
                else console.warn('Netease API 未就绪:', payload.error || 'unknown error')
                resolveNcmApiReady(payload)
            })
            .catch((err) => {
                const errorMessage = err?.message || 'unknown error'
                console.error('Netease API 启动失败:', err)
                resolveNcmApiReady({ ready: false, error: errorMessage })
            })

        app.on('activate', () => {
            if (BrowserWindow.getAllWindows().length === 0) {
                createWindow()
                return
            }
            const win = getMainWindow()
            if (win) {
                if (!win.isVisible()) win.show()
                win.focus()
            }
        })
    })
}
