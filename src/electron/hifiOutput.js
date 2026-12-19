const {
    getPublicState,
    listMpvAudioDevices,
    normalizeVolume,
} = require('./hifi/mpvLocator')
const { createMpvSessionController } = require('./hifi/mpvSession')

const moduleState = {
    initialized: false,
    app: null,
    getWindow: null,
    controller: null,
}

function registerHifiOutputIpc(options = {}) {
    if (moduleState.initialized) return
    moduleState.initialized = true
    moduleState.app = options.app || null
    moduleState.getWindow = typeof options.getWindow === 'function' ? options.getWindow : () => options.win

    const ipcMain = options.ipcMain
    const dialog = options.dialog
    if (!ipcMain) return

    const controller = createMpvSessionController({
        getApp: () => moduleState.app,
        getWindow: () => moduleState.getWindow?.(),
        normalizeAllowedMediaPath: options.normalizeAllowedMediaPath,
    })
    moduleState.controller = controller

    const handle = (channel, fn) => {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, fn)
    }

    handle('hifi-output:get-state', (_event, config = {}) => getPublicState(config, { app: moduleState.app }))
    handle('hifi-output:list-devices', (_event, config = {}) => listMpvAudioDevices(config, { app: moduleState.app }))
    handle('hifi-output:start', (_event, request = {}) => controller.startMpvSession(request))
    handle('hifi-output:set-paused', (_event, request = {}) => (
        controller.controlActiveSession(request.sessionId, ['set_property', 'pause', request.paused === true])
    ))
    handle('hifi-output:seek', (_event, request = {}) => {
        const position = Math.max(0, Number(request.position) || 0)
        return controller.seekActiveSession(request.sessionId, position)
    })
    handle('hifi-output:set-volume', (_event, request = {}) => (
        controller.controlActiveSession(request.sessionId, ['set_property', 'volume', normalizeVolume(request.volume)])
    ))
    handle('hifi-output:set-loop', (_event, request = {}) => (
        controller.controlActiveSession(request.sessionId, ['set_property', 'loop-file', request.loop ? 'inf' : 'no'])
    ))
    handle('hifi-output:stop', (_event, request = {}) => {
        if (!controller.getActiveSession(request.sessionId)) return { ok: true }
        return controller.stopActiveSession()
    })
    handle('hifi-output:select-mpv', async () => {
        if (!dialog) return null
        const filters = process.platform === 'win32'
            ? [{ name: 'MPV', extensions: ['exe'] }]
            : [{ name: 'MPV', extensions: ['*'] }]
        const { canceled, filePaths } = await dialog.showOpenDialog({
            properties: ['openFile'],
            filters,
        })
        if (canceled) return null
        return filePaths?.[0] || null
    })

    options.app?.on?.('before-quit', event => {
        if (!event.defaultPrevented) controller.stopActiveSessionSync()
    })
    options.app?.on?.('will-quit', () => controller.stopActiveSessionSync())
}

module.exports = {
    registerHifiOutputIpc,
}
