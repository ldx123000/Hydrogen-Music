function registerLyricWindowIpc({ ipcMain, win, getWindow, lyricFunctions }) {
    const resolveMainWindow = typeof getWindow === 'function' ? getWindow : () => win
    const sendToMain = (channel, ...args) => {
        const activeWin = resolveMainWindow()
        if (!activeWin || activeWin.isDestroyed?.()) return false
        if (!activeWin.webContents || activeWin.webContents.isDestroyed?.()) return false
        activeWin.webContents.send(channel, ...args)
        return true
    }
    const withLyricWindow = (operation, missingFallback = null, errorFallback = missingFallback) => {
        try {
            const lyricWindow = lyricFunctions.getLyricWindow()
            if (!lyricWindow || lyricWindow.isDestroyed?.()) return missingFallback
            return operation(lyricWindow)
        } catch (error) {
            return typeof errorFallback === 'function' ? errorFallback(error) : errorFallback
        }
    }
    const sendLyricWindowUpdate = data => {
        return withLyricWindow(lyricWindow => {
            if (!lyricWindow.webContents || lyricWindow.webContents.isDestroyed?.()) return false
            lyricWindow.webContents.send('lyric-update', data)
            return true
        }, false)
    }

    ipcMain.handle('create-lyric-window', async () => {
        try {
            return lyricFunctions.createLyricWindow()
                ? { success: true, message: '桌面歌词窗口已创建' }
                : { success: false, message: '创建窗口失败' }
        } catch (_) {
            return { success: false, message: '创建失败' }
        }
    })

    ipcMain.handle('close-lyric-window', async () => {
        try {
            if (lyricFunctions.closeLyricWindow) {
                lyricFunctions.closeLyricWindow()
                return { success: true, message: '桌面歌词窗口已关闭' }
            }
            return { success: false, message: '桌面歌词功能不可用' }
        } catch (_) {
            return { success: false, message: '关闭失败' }
        }
    })

    ipcMain.handle('set-lyric-window-movable', async (_event, movable) => {
        try {
            if (lyricFunctions.setLyricWindowMovable) {
                lyricFunctions.setLyricWindowMovable(movable)
                return { success: true, message: '窗口移动状态已更新' }
            }
            return { success: false, message: '桌面歌词功能不可用' }
        } catch (_) {
            return { success: false, message: '设置失败' }
        }
    })

    ipcMain.on('update-lyric-data', (_event, data) => {
        sendLyricWindowUpdate(data)
    })

    ipcMain.on('request-lyric-data', () => {
        sendToMain('get-current-lyric-data')
    })

    ipcMain.handle('is-lyric-window-visible', () => {
        return withLyricWindow(lyricWindow => lyricWindow.isVisible(), false)
    })

    ipcMain.handle('resize-lyric-window', (_event, { width, height } = {}) => {
        return withLyricWindow(
            lyricWindow => {
                lyricWindow.setSize(width, height)
                return { success: true }
            },
            { success: false, error: '窗口不存在' },
            error => ({ success: false, error: error.message }),
        )
    })

    ipcMain.handle('get-lyric-window-bounds', () => {
        return withLyricWindow(lyricWindow => lyricWindow.getBounds(), null)
    })

    ipcMain.handle('get-lyric-window-min-max', () => {
        if (process.platform === 'darwin') return null
        return withLyricWindow(lyricWindow => {
            const [minWidth, minHeight] = lyricWindow.getMinimumSize()
            const [maxWidth, maxHeight] = lyricWindow.getMaximumSize()
            return { minWidth, minHeight, maxWidth, maxHeight }
        }, null)
    })

    ipcMain.on('set-lyric-window-min-max', (_event, { minWidth, minHeight, maxWidth, maxHeight } = {}) => {
        if (process.platform === 'darwin') return
        withLyricWindow(lyricWindow => {
            if (typeof minWidth === 'number' && typeof minHeight === 'number') {
                lyricWindow.setMinimumSize(Math.max(0, Math.round(minWidth)), Math.max(0, Math.round(minHeight)))
            }
            if (typeof maxWidth === 'number' && typeof maxHeight === 'number') {
                lyricWindow.setMaximumSize(Math.max(0, Math.round(maxWidth)), Math.max(0, Math.round(maxHeight)))
            }
        })
    })

    ipcMain.handle('get-lyric-window-content-bounds', () => {
        if (process.platform === 'darwin') return null
        return withLyricWindow(lyricWindow => lyricWindow.getContentBounds(), null)
    })

    ipcMain.on('move-lyric-window-content-to', (_event, { x, y, width, height } = {}) => {
        if (process.platform === 'darwin') return
        if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') return
        withLyricWindow(lyricWindow => {
            lyricWindow.setContentBounds({
                x: Math.round(x),
                y: Math.round(y),
                width: Math.round(width),
                height: Math.round(height),
            })
        })
    })

    ipcMain.on('set-lyric-window-resizable', (_event, { resizable } = {}) => {
        if (process.platform !== 'win32') return
        withLyricWindow(lyricWindow => {
            lyricWindow.setResizable(!!resizable)
        })
    })

    ipcMain.on('lyric-window-closed', () => {
        sendToMain('desktop-lyric-closed')
    })
}

module.exports = { registerLyricWindowIpc }
