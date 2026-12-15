function registerLyricWindowIpc({ ipcMain, win, lyricFunctions }) {
    const withLyricWindow = (operation, missingFallback = null, errorFallback = missingFallback) => {
        try {
            const lyricWindow = lyricFunctions.getLyricWindow()
            if (!lyricWindow || lyricWindow.isDestroyed()) return missingFallback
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
        } catch (error) {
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
        } catch (error) {
            return { success: false, message: '关闭失败' }
        }
    })

    ipcMain.handle('set-lyric-window-movable', async (event, movable) => {
        try {
            if (lyricFunctions.setLyricWindowMovable) {
                lyricFunctions.setLyricWindowMovable(movable)
                return { success: true, message: '窗口移动状态已更新' }
            }
            return { success: false, message: '桌面歌词功能不可用' }
        } catch (error) {
            return { success: false, message: '设置失败' }
        }
    })

    ipcMain.on('update-lyric-data', (event, data) => {
        sendLyricWindowUpdate(data)
    })

    ipcMain.on('request-lyric-data', (event) => {
        win.webContents.send('get-current-lyric-data')
    })

    ipcMain.on('current-lyric-data', (event, data) => {
        sendLyricWindowUpdate(data)
    })

    ipcMain.handle('is-lyric-window-visible', () => {
        return withLyricWindow(lyricWindow => lyricWindow.isVisible(), false)
    });

    // 调整桌面歌词窗口大小
    ipcMain.handle('resize-lyric-window', (event, { width, height } = {}) => {
        return withLyricWindow(
            lyricWindow => {
                lyricWindow.setSize(width, height)
                return { success: true }
            },
            { success: false, error: '窗口不存在' },
            error => ({ success: false, error: error.message })
        )
    });

    // 获取桌面歌词窗口位置与尺寸
    ipcMain.handle('get-lyric-window-bounds', () => {
        return withLyricWindow(lyricWindow => lyricWindow.getBounds(), null)
    });

    // 移动桌面歌词窗口到指定坐标（基于屏幕坐标）
    ipcMain.on('move-lyric-window', (event, { x, y } = {}) => {
        if (typeof x !== 'number' || typeof y !== 'number') return
        withLyricWindow(lyricWindow => {
            lyricWindow.setPosition(Math.round(x), Math.round(y))
        })
    });

    // 按增量移动桌面歌词窗口（无需预先获取窗口位置）
    ipcMain.on('move-lyric-window-by', (event, { dx, dy } = {}) => {
        if (process.platform === 'darwin') return; // macOS 保持原生
        if (typeof dx !== 'number' || typeof dy !== 'number') return
        withLyricWindow(lyricWindow => {
            const { x, y } = lyricWindow.getBounds()
            lyricWindow.setPosition(Math.round(x + dx), Math.round(y + dy))
        })
    });

    // 将窗口移动到指定位置，并强制保持给定宽高
    ipcMain.on('move-lyric-window-to', (event, { x, y, width, height } = {}) => {
        if (process.platform === 'darwin') return; // macOS 保持原生
        if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') return
        withLyricWindow(lyricWindow => {
            lyricWindow.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) })
        })
    });

    // 读取窗口最小/最大尺寸（Windows专用）
    ipcMain.handle('get-lyric-window-min-max', () => {
        if (process.platform === 'darwin') return null;
        return withLyricWindow(lyricWindow => {
            const [minWidth, minHeight] = lyricWindow.getMinimumSize()
            const [maxWidth, maxHeight] = lyricWindow.getMaximumSize()
            return { minWidth, minHeight, maxWidth, maxHeight }
        }, null)
    });

    // 设置窗口最小/最大尺寸（Windows专用）
    ipcMain.on('set-lyric-window-min-max', (event, { minWidth, minHeight, maxWidth, maxHeight } = {}) => {
        if (process.platform === 'darwin') return;
        withLyricWindow(lyricWindow => {
            if (typeof minWidth === 'number' && typeof minHeight === 'number') {
                lyricWindow.setMinimumSize(Math.max(0, Math.round(minWidth)), Math.max(0, Math.round(minHeight)))
            }
            if (typeof maxWidth === 'number' && typeof maxHeight === 'number') {
                lyricWindow.setMaximumSize(Math.max(0, Math.round(maxWidth)), Math.max(0, Math.round(maxHeight)))
            }
        })
    });

    // 设置窗口宽高比（Windows专用）
    ipcMain.on('set-lyric-window-aspect-ratio', (event, { aspectRatio } = {}) => {
        if (process.platform === 'darwin') return;
        withLyricWindow(lyricWindow => {
            const ratio = typeof aspectRatio === 'number' ? aspectRatio : 0
            lyricWindow.setAspectRatio(ratio > 0 ? ratio : 0)
        })
    });

    // 读取内容区域的bounds（Windows专用）
    ipcMain.handle('get-lyric-window-content-bounds', () => {
        if (process.platform === 'darwin') return null;
        return withLyricWindow(lyricWindow => lyricWindow.getContentBounds(), null)
    });

    // 设置内容区域的bounds（Windows专用）
    ipcMain.on('move-lyric-window-content-to', (event, { x, y, width, height } = {}) => {
        if (process.platform === 'darwin') return;
        if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') return
        withLyricWindow(lyricWindow => {
            lyricWindow.setContentBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) })
        })
    });

    // 设置桌面歌词窗口的可调整大小状态（用于拖拽期间临时禁用）
    ipcMain.on('set-lyric-window-resizable', (event, { resizable } = {}) => {
        if (process.platform !== 'win32') return; // 仅Windows需要
        withLyricWindow(lyricWindow => {
            lyricWindow.setResizable(!!resizable)
        })
    });

    // 处理桌面歌词窗口关闭通知
    ipcMain.on('lyric-window-closed', () => {
        // 通知主窗口桌面歌词已关闭
        win.webContents.send('desktop-lyric-closed');
    });
}

module.exports = { registerLyricWindowIpc }
