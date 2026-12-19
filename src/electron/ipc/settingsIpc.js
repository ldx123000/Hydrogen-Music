const { isDeepStrictEqual } = require('node:util')
const fsp = require('node:fs/promises')
const path = require('path')
const {
    getDefaultSettings,
    normalizeSettings,
} = require('../../shared/settingsSchema.mjs')

async function normalizeDirectoryPath(value) {
    if (typeof value !== 'string') return null
    const trimmedPath = value.trim()
    if (!trimmedPath) return null

    try {
        const stats = await fsp.stat(trimmedPath)
        if (stats.isDirectory()) return trimmedPath
        if (stats.isFile()) return path.dirname(trimmedPath)
    } catch (_) {}

    return trimmedPath
}

async function normalizeDirectorySettings(settings) {
    const normalizedSettings = normalizeSettings(settings)
    const rawFolders = Array.isArray(normalizedSettings.local.localFolder)
        ? normalizedSettings.local.localFolder
        : []
    const [downloadFolder, videoFolder, normalizedFolders] = await Promise.all([
        normalizeDirectoryPath(normalizedSettings.local.downloadFolder),
        normalizeDirectoryPath(normalizedSettings.local.videoFolder),
        Promise.all(rawFolders.map(normalizeDirectoryPath)),
    ])
    normalizedSettings.local.downloadFolder = downloadFolder
    normalizedSettings.local.videoFolder = videoFolder
    normalizedSettings.local.localFolder = Array.from(new Set(normalizedFolders.filter(Boolean)))
    return normalizedSettings
}

function registerSettingsIpc({ ipcMain, settingsStore, getWindow, win, registerShortcuts }) {
    const resolveWindow = typeof getWindow === 'function' ? getWindow : () => win
    // 目录校验会让出事件循环。迁移、整份保存和单个开关必须按 IPC 到达顺序提交。
    let pending = Promise.resolve()
    function enqueue(task) {
        const result = pending.then(task)
        pending = result.catch(error => console.error('处理设置请求失败:', error))
        return result
    }

    ipcMain.handle('set-settings', (_e, settings) => enqueue(async () => {
        const parsed = typeof settings === 'string' ? JSON.parse(settings) : settings
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('无效的设置数据')
        const normalized = await normalizeDirectorySettings(parsed)
        settingsStore.set('settings', normalized)
        const activeWin = resolveWindow()
        activeWin?.emit?.('save-window-state')
        registerShortcuts(activeWin, settingsStore, normalized)
        return normalized
    }))

    ipcMain.handle('set-remember-window-size', (_event, enabled) => enqueue(() => {
        if (typeof enabled !== 'boolean') throw new TypeError('rememberWindowSize must be a boolean')
        const settings = normalizeSettings(settingsStore.get('settings'))
        settings.other.rememberWindowSize = enabled
        settingsStore.set('settings', settings)
        resolveWindow()?.emit?.('save-window-state')
        return settings
    }))

    ipcMain.handle('get-settings', () => enqueue(async () => {
        const settings = settingsStore.get('settings')
        if (settings) {
            const normalizedSettings = await normalizeDirectorySettings(settings)
            if (!isDeepStrictEqual(settings, normalizedSettings)) {
                settingsStore.set('settings', normalizedSettings)
            }
            return normalizedSettings
        }

        const initSettings = getDefaultSettings()
        settingsStore.set('settings', initSettings)
        registerShortcuts(resolveWindow(), settingsStore, initSettings)
        return initSettings
    }))
}

module.exports = {
    registerSettingsIpc,
}
