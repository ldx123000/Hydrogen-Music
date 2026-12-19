const { app, Menu } = require('electron')
const { getMainWindow, sendToMainWindow } = require('./mainWindowBridge')
const { updateApplicationMenu } = require('./shortcuts')

function buildDockMenu(songInfo) {
    if (process.platform !== 'darwin') return
    const menuTemplate = []

    if (songInfo && songInfo.name && songInfo.artist) {
        menuTemplate.push(
            { label: `${songInfo.name} - ${songInfo.artist}`, enabled: false },
            { type: 'separator' },
        )
    }

    menuTemplate.push(
        { label: '播放/暂停', click: () => sendToMainWindow('music-playing-control') },
        { label: '上一首', click: () => sendToMainWindow('music-song-control', 'last') },
        { label: '下一首', click: () => sendToMainWindow('music-song-control', 'next') },
    )

    app.dock?.setMenu(Menu.buildFromTemplate(menuTemplate))
}

function updateMacTrackMenus(songInfo) {
    if (process.platform !== 'darwin') return
    buildDockMenu(songInfo)

    const win = getMainWindow()
    try {
        updateApplicationMenu(win, app, songInfo)
    } catch (error) {
        console.error('更新应用菜单失败:', error)
    }

    if (win && songInfo && typeof songInfo === 'object' && songInfo.name) {
        const title = songInfo.artist
            ? `${songInfo.name} - ${songInfo.artist} - Hydrogen Music`
            : `${songInfo.name} - Hydrogen Music`
        win.setTitle(title)
    }
}

module.exports = {
    buildDockMenu,
    updateMacTrackMenus,
}
