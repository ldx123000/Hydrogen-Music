const { BrowserWindow } = require('electron')
const path = require('path')
const { getMainWindow } = require('./mainWindowBridge')

const PRELOAD_PATH = path.resolve(__dirname, './preload.js')
const DIST_LYRIC_HTML = path.resolve(__dirname, '../../dist/desktop-lyric.html')
const isDevServer = () => process.resourcesPath.indexOf(path.join('node_modules')) !== -1

let lyricWindow = null

function getLyricWindow() {
    if (!lyricWindow || lyricWindow.isDestroyed()) return null
    return lyricWindow
}

function createLyricWindow() {
    const existing = getLyricWindow()
    if (existing) {
        existing.focus()
        return existing
    }

    const lyricWin = new BrowserWindow({
        width: 500,
        height: 350,
        minWidth: 500,
        minHeight: 250,
        maxWidth: 900,
        maxHeight: 500,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: true,
        movable: true,
        minimizable: false,
        maximizable: false,
        closable: true,
        focusable: true,
        show: false,
        backgroundColor: 'transparent',
        webPreferences: {
            preload: PRELOAD_PATH,
            webSecurity: !isDevServer(),
            nodeIntegration: false,
            contextIsolation: true,
            allowRunningInsecureContent: true,
            // Desktop lyrics should keep animating while another app is focused.
            backgroundThrottling: false,
        },
    })

    lyricWindow = lyricWin
    lyricWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

    if (isDevServer()) {
        lyricWin.loadURL('http://localhost:5173/desktop-lyric.html')
        lyricWin.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
            console.warn('Dev server not available (desktop lyric), fallback to dist:', errorCode, errorDescription)
            try { lyricWin.loadFile(DIST_LYRIC_HTML) } catch (e) { console.error('Fallback lyric loadFile failed:', e) }
        })
    } else {
        lyricWin.loadFile(DIST_LYRIC_HTML)
    }

    let bumpTopMostTimer = null
    const clearBumpTopMostTimer = () => {
        if (!bumpTopMostTimer) return
        clearTimeout(bumpTopMostTimer)
        bumpTopMostTimer = null
    }

    const bumpTopMost = () => {
        if (lyricWin.isDestroyed()) return
        try {
            lyricWin.setAlwaysOnTop(true)
            if (typeof lyricWin.moveTop === 'function') {
                lyricWin.moveTop()
            }
        } catch (_) {}
    }

    const scheduleBumpTopMost = (delay = 0) => {
        clearBumpTopMostTimer()
        bumpTopMostTimer = setTimeout(() => {
            bumpTopMostTimer = null
            bumpTopMost()
        }, delay)
    }

    const showTimer = setTimeout(() => {
        if (lyricWin && !lyricWin.isDestroyed() && !lyricWin.isVisible()) {
            lyricWin.show()
            bumpTopMost()
        }
    }, 2000)

    lyricWin.once('ready-to-show', () => {
        clearTimeout(showTimer)
        if (lyricWin.isDestroyed()) return
        lyricWin.show()
        try { lyricWin.setAlwaysOnTop(true, 'screen-saver') } catch (_) {}
        scheduleBumpTopMost(50)
    })

    const owner = getMainWindow()
    const onOwnerFocusChange = () => scheduleBumpTopMost(40)
    lyricWin.once('closed', () => {
        clearTimeout(showTimer)
        clearBumpTopMostTimer()
        owner?.off('focus', onOwnerFocusChange)
        owner?.off('blur', onOwnerFocusChange)
        if (lyricWindow === lyricWin) lyricWindow = null
    })

    lyricWin.setMenu(null)

    if (process.platform === 'win32') {
        for (const evt of ['show', 'focus', 'restore']) {
            lyricWin.on(evt, bumpTopMost)
        }
        for (const evt of ['blur', 'resize']) {
            lyricWin.on(evt, () => scheduleBumpTopMost(80))
        }
        owner?.on('focus', onOwnerFocusChange)
        owner?.on('blur', onOwnerFocusChange)
    }

    return lyricWin
}

function closeLyricWindow() {
    const existing = getLyricWindow()
    if (!existing) {
        lyricWindow = null
        return
    }
    existing.close()
    lyricWindow = null
}

function setLyricWindowMovable(movable) {
    const existing = getLyricWindow()
    if (existing) existing.setMovable(!!movable)
}

module.exports = {
    closeLyricWindow,
    createLyricWindow,
    getLyricWindow,
    setLyricWindowMovable,
}
