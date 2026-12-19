const axios = require('axios')

const GITHUB_RELEASE_TIMEOUT_MS = 10000

function isNewerVersion(candidate, current) {
    const pa = String(candidate).split('.').map(n => parseInt(n, 10) || 0)
    const pb = String(current).split('.').map(n => parseInt(n, 10) || 0)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const da = pa[i] || 0
        const db = pb[i] || 0
        if (da > db) return true
        if (da < db) return false
    }
    return false
}

function registerUpdateIpc({ ipcMain, win, getWindow, app }) {
    const resolveWindow = typeof getWindow === 'function' ? getWindow : () => win
    const send = (channel, ...args) => {
        const activeWin = resolveWindow()
        if (!activeWin || activeWin.isDestroyed?.()) return
        if (!activeWin.webContents || activeWin.webContents.isDestroyed?.()) return
        activeWin.webContents.send(channel, ...args)
    }
    const setProgress = value => {
        const activeWin = resolveWindow()
        if (!activeWin || activeWin.isDestroyed?.()) return
        try { activeWin.setProgressBar(value) } catch (_) {}
    }

    let autoUpdaterInitialized = false
    let manualCheckInProgress = false
    let downloadCancellationToken = null

    function ensureAutoUpdater() {
        const updaterModule = require('electron-updater')
        const { autoUpdater } = updaterModule
        if (autoUpdaterInitialized) return updaterModule
        autoUpdaterInitialized = true

        autoUpdater.autoDownload = false
        autoUpdater.autoInstallOnAppQuit = false

        autoUpdater.on('update-available', info => {
            console.log('发现新版本:', info.version)
            if (manualCheckInProgress) {
                manualCheckInProgress = false
                send('manual-update-available', info.version)
                return
            }
            send('check-update', info.version)
        })

        autoUpdater.on('update-not-available', info => {
            console.log('当前版本已是最新:', info?.version)
            const wasManual = manualCheckInProgress
            manualCheckInProgress = false
            send('update-not-available', wasManual ? undefined : info?.version)
        })

        autoUpdater.on('download-progress', progressObj => {
            const percent = Math.round(progressObj.percent)
            console.log(`更新下载进度: ${percent}%`)
            send('update-download-progress', percent)
            setProgress(percent / 100)
        })

        autoUpdater.on('update-downloaded', info => {
            console.log('更新下载完成:', info.version)
            downloadCancellationToken = null
            setProgress(-1)
            send('update-downloaded', info.version)
        })

        autoUpdater.on('error', error => {
            console.error('更新错误:', error)
            downloadCancellationToken = null
            manualCheckInProgress = false
            setProgress(-1)
            send('update-error', error?.message || '检查更新失败')
        })

        return updaterModule
    }

    ipcMain.on('check-for-update', async () => {
        // macOS 使用 GitHub API 手动检查更新
        if (process.platform === 'darwin') {
            try {
                const current = app.getVersion()
                const api = 'https://api.github.com/repos/ldx123000/Hydrogen-Music/releases/latest'
                const { data } = await axios.get(api, {
                    headers: { 'User-Agent': 'HydrogenMusic-Updater' },
                    timeout: GITHUB_RELEASE_TIMEOUT_MS,
                })
                let latest = data?.tag_name || data?.name || ''
                if (typeof latest === 'string' && latest.startsWith('v')) latest = latest.slice(1)

                if (latest && isNewerVersion(latest, current)) {
                    const pageUrl = data.html_url || `https://github.com/ldx123000/Hydrogen-Music/releases/tag/v${latest}`
                    console.log('手动检查更新完成（macOS），发现新版本:', latest, pageUrl)
                    send('manual-update-available', latest, pageUrl)
                } else {
                    console.log('手动检查更新完成（macOS），当前已是最新版本')
                    send('update-not-available')
                }
            } catch (error) {
                console.error('手动检查更新失败（macOS）:', error)
                send('update-error', error?.message || '检查更新失败')
            }
            return
        }

        const { autoUpdater } = ensureAutoUpdater()
        manualCheckInProgress = true
        try {
            const result = await autoUpdater.checkForUpdates()
            // Dev / unpacked builds resolve to null without firing any autoUpdater event.
            if (result == null && manualCheckInProgress) {
                manualCheckInProgress = false
                send('update-not-available')
            }
        } catch (error) {
            if (manualCheckInProgress) {
                manualCheckInProgress = false
                send('update-error', error?.message || '检查更新失败')
            }
        }
    })

    ipcMain.on('download-update', () => {
        const { autoUpdater, CancellationToken } = ensureAutoUpdater()
        console.log('开始下载更新...')
        downloadCancellationToken?.cancel?.()
        downloadCancellationToken = typeof CancellationToken === 'function' ? new CancellationToken() : null
        const token = downloadCancellationToken
        autoUpdater.downloadUpdate(token || undefined)
            .catch(error => {
                if (downloadCancellationToken === token) downloadCancellationToken = null
                setProgress(-1)
                if (token?.cancelled) return
                console.error('下载更新失败:', error)
                // autoUpdater's error listener already emits update-error for updater failures.
            })
    })

    ipcMain.on('install-update', () => {
        const { autoUpdater } = ensureAutoUpdater()
        console.log('开始安装更新并重启应用...')
        autoUpdater.quitAndInstall()
    })

    ipcMain.on('cancel-update', () => {
        console.log('用户取消了更新')
        downloadCancellationToken?.cancel?.()
        downloadCancellationToken = null
        setProgress(-1)
    })

    return {
        initAutoUpdater({ isDevServer = false } = {}) {
            if (isDevServer || process.platform === 'darwin') return
            const { autoUpdater } = ensureAutoUpdater()
            autoUpdater.checkForUpdatesAndNotify().catch(error => {
                console.warn('自动检查更新失败:', error?.message || error)
            })
        },
    }
}

module.exports = { registerUpdateIpc }
