let activeWindow = null

function getMainWindow() {
    if (!activeWindow || activeWindow.isDestroyed?.()) return null
    return activeWindow
}

function setMainWindow(win) {
    activeWindow = win || null
}

function sendToMainWindow(channel, ...args) {
    const win = getMainWindow()
    if (!win?.webContents || win.webContents.isDestroyed?.()) return false
    win.webContents.send(channel, ...args)
    return true
}

function setMainWindowProgress(progress) {
    const win = getMainWindow()
    if (!win) return
    try {
        win.setProgressBar(progress)
    } catch (_) {}
}

function emitMainWindow(event, ...args) {
    const win = getMainWindow()
    if (!win) return false
    win.emit(event, ...args)
    return true
}

module.exports = {
    emitMainWindow,
    getMainWindow,
    sendToMainWindow,
    setMainWindow,
    setMainWindowProgress,
}
